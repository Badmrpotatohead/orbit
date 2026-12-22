import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const settle = async () => { for (let i = 0; i < 15; i++) await new Promise(setImmediate); };

function runtime({ clean = false, mobile = false, auto = true, shipped = false, stop = 1, width = 1440, height = 900, freeWidth = 620 } = {}) {
  const dom = new JSDOM(`<body>
    <button id="rp-btn-pipeline"></button><div id="sidebar-projects"><div class="sb-row" data-slug="acme-web">Acme Web</div></div>
    <button id="coord-mode-btn-sessions">Sessions</button><button id="coord-mode-btn-image-studio">Studio</button>
    <div class="rp-pipeline-header">Pipeline</div><div id="rp-pipeline-list" style="overflow-y:auto">
    <div data-rp-reducer-header="approval">Launchpad</div><div data-rp-reducer-header="launchpad">Queued</div>
    <div data-rp-reducer-header="history">History</div></div></body>`, {
    url: `https://demo.example/${mobile ? 'mobile/' : ''}${clean ? '?clean=1' : ''}#embed=1&scene=landing&ui=basic${auto ? `&tour=1&tour-stop=${stop}` : ''}`,
    runScripts: 'outside-only',
  });
  const w = dom.window, d = w.document;
  const timers = new Map(), frames = new Map(), messages = [], calls = [], rects = new Map(), observers = [];
  let tick = 0, id = 0;
  Object.defineProperty(w, 'parent', { value: { postMessage: (message) => messages.push(message) } });
  w.fetch = async () => new Response('{}');
  Object.assign(w, { Response, TextEncoder, TextDecoder });
  w.setTimeout = (fn, ms) => { const key = ++id; timers.set(key, { fn, due: tick + ms }); return key; };
  w.clearTimeout = (key) => timers.delete(key);
  w.requestAnimationFrame = (fn) => { const key = ++id; frames.set(key, fn); return key; };
  w.cancelAnimationFrame = (key) => frames.delete(key);
  w.ResizeObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {} disconnect() {}
  };
  const rectangle = (x = 0, y = 0, width = w.innerWidth, height = w.innerHeight) => ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height });
  Object.defineProperty(w, 'innerWidth', { value: width, writable: true });
  Object.defineProperty(w, 'innerHeight', { value: height, writable: true });
  w.HTMLElement.prototype.getBoundingClientRect = function () {
    if (rects.has(this)) return rects.get(this);
    if (this.classList.contains('odt-card')) return rectangle(parseFloat(this.style.left) || 0, parseFloat(this.style.top) || 0, 310, Math.min(240, parseFloat(this.style.maxHeight) || 240));
    if (this.classList.contains('odt-ring')) return rectangle(parseFloat(this.style.left) || 0, parseFloat(this.style.top) || 0, 32, 32);
    return rectangle();
  };
  w.HTMLElement.prototype.getClientRects = function () { return this.hidden ? [] : [this.getBoundingClientRect()]; };
  w.HTMLElement.prototype.scrollIntoView = function () { calls.push('scroll'); };
  const targets = ['.rp-pipeline-header', null, '.sb-row', '#coord-mode-btn-sessions', '#coord-mode-btn-image-studio'];
  targets.forEach((selector, i) => { if (selector) rects.set(d.querySelector(selector), rectangle(100 + i * 130, 80, 100, 36)); });
  rects.set(d.getElementById('rp-pipeline-list'), rectangle(700, 130, 700, 720));
  const load = (file) => w.eval(read(`demo/runtime/${file}`));
  load('shim.js'); load('fixtures/index.js'); load('fixtures/queue.js'); load('scenario.js');
  w.eval(read('src/modules/approval-submission.cjs'));
  const demo = w.__demo;
  w.__demoAssets = { load: async (name) => { calls.push(`load:${name}`); } };
  const approvalCore = w.OrbitApprovalSubmission;
  Object.assign(w, {
    _apvCore: () => w.OrbitApprovalSubmission,
    _apvResolveApproveControl: (_id, button) => button,
    _apvRowConfirmedApproved: (id) => demo.state.Q.find(id)?.section !== 'approval',
    _apvConfirmedServerItem: (body) => body.entry,
    _apvApplyConfirmed: () => true,
    OrbitPipelineActionPolicy: { evaluatePipelineAction: () => ({ allowed: true }) },
    showToast() {}, showTitlebarNotification() {},
  });
  const dashboard = read('src/dashboard.html');
  w.eval(dashboard.slice(dashboard.indexOf('async function _apvRunApproval('), dashboard.indexOf('async function rpForceWaitingToPending(')));
  w.eval(dashboard.slice(dashboard.indexOf('async function pipelineApproveAllQueued('), dashboard.indexOf('function _apolloHighSkippedCards(')));
  const all = d.createElement('button'); all.id = 'rp-approve-all-btn'; all.textContent = 'Approve all';
  all.onclick = () => { calls.push('approve-all'); w.pipelineApproveAllQueued(); };
  d.getElementById('rp-pipeline-list').append(all);
  w.state = { settings: {}, pipelineData: [] }; w._rpPipelineData = [];
  // Emulate dashboard re-render from fixture/SSE updates, keeping the real synthetic
  // approval route and scenario transitions. Geometry is explicitly mocked, not a browser observation.
  function renderRow() {
    w.state.pipelineData = demo.state.Q.items.map(demo.state.Q.publicRow);
    const row = demo.state.Q.items.findLast((r) => r.project === 'acme-web' && Number(r.promptNumber) === 144);
    if (!row) return;
    let el = d.querySelector('.rp-pipeline-card');
    if (!el) { el = d.createElement('div'); el.className = 'rp-pipeline-card'; d.getElementById('rp-pipeline-list').append(el); }
    el.dataset.queueRowId = row.queueRowId;
    rects.set(el, rectangle(760, 220, 540, 110));
    const old = el.querySelector('button');
    if (old && old.id !== `approve-btn-${row.queueRowId}`) old.remove();
    if (row.section === 'approval' && !el.querySelector('button')) {
      const b = d.createElement('button'); b.id = `approve-btn-${row.queueRowId}`; b.textContent = 'Approve';
      b.onclick = () => { calls.push('approve'); w.pipelineApproveQueueItem('acme-web', row.queueRowId, 'Acme Web', '144', b).then((result) => { assert.equal(result.outcome, 'confirmed'); renderRow(); }); };
      el.append(b); rects.set(b, rectangle(1260, 240, 28, 28));
    } else if (row.section !== 'approval') old?.remove();
  }
  const emit = demo.sse.emit;
  demo.sse.emit = (event) => { emit(event); renderRow(); };
  demo.ui.openPipeline = async () => { calls.push('pipeline'); };
  demo.ui.wait = async (fn) => { for (let i = 0; i < 20; i++) { const result = fn(); if (result) return result; await new Promise(setImmediate); } return null; };
  demo.ui.home = () => calls.push('home');
  demo.ui.closePipeline = () => calls.push('close-pipeline');
  demo.ui.closeProjectWindows = async () => calls.push('close-projects');
  demo.ui.freeRect = () => ({ x: 14, y: 14, width: freeWidth, height: 800 });
  demo.ui.openProject = async (slug, tab, opts) => { calls.push({ slug, tab, opts }); return { id: 'tour-project' }; };
  demo.ui.layout = (win, rect) => calls.push({ layout: win.id, rect });
  demo.scenes['sessions-live'] = { run: async () => { calls.push('sessions-live'); } };
  demo.scenes.studio = { run: async () => { calls.push('studio'); } };
  w.closeWindow = (key) => calls.push(`close:${key}`);
  if (shipped) {
    const row = demo.scenario.api.land({ project: 'acme-web', promptNumber: 144, description: 'Previously shipped prompt' });
    demo.scenario.api.finish(row);
  }
  load('tour.js');
  w.dispatchEvent(new w.Event('orbit-demo:ready'));
  function flushFrame() { const batch = [...frames.values()]; frames.clear(); batch.forEach((fn) => fn()); }
  function advance(ms) {
    const end = tick + ms;
    while (true) {
      const item = [...timers].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!item) break;
      tick = item[1].due; timers.delete(item[0]); item[1].fn();
    }
    tick = end; flushFrame();
  }
  return { dom, w, d, demo, calls, messages, rects, rectangle, flushFrame, advance, observers, approvalCore };
}

test('five live targets, real approval, next actions and host-only final navigation', async (t) => {
  const r = runtime(); t.after(() => { r.demo.tour.skip(); r.dom.window.close(); }); await settle(); r.flushFrame();
  assert.equal(r.demo.tour.active, true);
  assert.equal(r.d.querySelectorAll('.odt-ring:not([hidden])').length, 1);
  assert.equal(r.d.querySelectorAll('[data-demo-tour-highlight]').length, 3);
  const next = () => r.d.querySelector('.odt-primary').click();
  next(); await settle(); r.flushFrame();
  const row = r.demo.state.Q.items.find((v) => v.project === 'acme-web' && Number(v.promptNumber) === 144);
  assert.equal(row.section, 'approval');
  assert.equal(r.calls.filter((v) => v === 'approve').length, 0);
  assert.equal(r.d.querySelector('.odt-primary').disabled, true);
  assert.equal(r.d.querySelector('.odt-card p').textContent, 'Click the check mark on #144 to approve it.');
  r.d.getElementById(`approve-btn-${row.queueRowId}`).click(); await settle(); r.flushFrame();
  assert.equal(r.calls.filter((v) => v === 'approve').length, 1);
  assert.equal(row.section, 'launchpad');
  assert.match(r.d.querySelector('.odt-card p').textContent, /queued/);
  assert.equal(r.d.querySelectorAll('.odt-ring:not([hidden])').length, 0); // Current Approve no longer exists
  assert.equal(r.d.querySelector('.odt-primary').disabled, true);
  r.advance(r.demo.scenario.timing.approveAt);
  assert.equal(row.section, 'running');
  assert.match(r.d.querySelector('.odt-card p').textContent, /running/);
  r.advance(r.demo.scenario.timing.shipAt - r.demo.scenario.timing.approveAt);
  assert.equal(row.verdict, 'shipped');
  assert.match(r.d.querySelector('.odt-card p').textContent, /Shipped/);
  assert.equal(r.d.querySelector('.odt-primary').disabled, false);
  next(); await settle();
  const project = r.calls.find((v) => v?.slug === 'acme-web');
  assert.equal(project.tab, 'Status');
  assert.equal(project.opts.maximize, true);
  assert.ok(r.calls.includes('close-pipeline'));
  next(); await settle(); assert.ok(r.calls.includes('sessions-live'));
  next(); await settle(); assert.ok(r.calls.includes('studio'));
  next(); await settle(); r.flushFrame();
  assert.equal(r.d.querySelectorAll('.odt-ring:not([hidden])').length, 0);
  r.d.querySelector('.odt-actions button').click();
  assert.deepEqual(r.messages.filter((m) => m.type === 'demo_tour_step').map((m) => m.n), [1, 2, 3, 4, 5]);
  assert.ok(r.messages.some((m) => m.type === 'demo_tour_started'));
  assert.ok(r.messages.some((m) => m.type === 'demo_tour_finished'));
  assert.ok(r.messages.some((m) => m.type === 'orbit-demo:navigate' && m.href === '/install'));
  r.d.querySelector('.odt-actions a').click();
  assert.ok(r.messages.some((m) => m.type === 'orbit-demo:navigate' && m.href === '/#join'));
});

test('rings re-anchor on resize, clipping, replacement and late target arrival; Escape disposes everything', async (t) => {
  const r = runtime(); t.after(() => r.dom.window.close()); await settle(); r.flushFrame();
  const pipeline = r.d.querySelector('.rp-pipeline-header'), ring = r.d.querySelector('.odt-ring');
  assert.equal(ring.style.left, '168px');
  r.w.innerWidth = 1920; r.w.innerHeight = 1080;
  r.rects.set(pipeline, r.rectangle(1600, 120, 180, 40));
  r.w.dispatchEvent(new r.w.Event('resize')); r.flushFrame();
  assert.equal(ring.style.left, '1748px'); assert.equal(ring.style.top, '80px');
  r.rects.set(pipeline, r.rectangle(2000, 120, 100, 40));
  r.d.dispatchEvent(new r.w.Event('scroll')); r.flushFrame(); assert.equal(ring.hidden, true);
  const studio = r.d.getElementById('coord-mode-btn-image-studio'); studio.remove();
  await settle(); r.flushFrame(); assert.equal(r.d.querySelectorAll('.odt-ring')[4].hidden, true);
  r.d.body.append(studio); await settle(); r.flushFrame(); assert.equal(r.d.querySelectorAll('.odt-ring')[4].hidden, true); // Only the current stop is marked
  const approve = r.d.querySelector('[id^="approve-btn-"]');
  r.rects.set(approve, r.rectangle(1200, 950, 28, 28)); r.flushFrame();
  assert.equal(r.d.querySelectorAll('.odt-ring')[1].hidden, true); // viewport visible, ancestor clipped
  r.w.document.dispatchEvent(new r.w.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(r.d.getElementById('orbit-demo-tour'), null);
  assert.equal(r.d.querySelectorAll('[data-demo-tour-highlight]').length, 0);
  assert.equal(r.demo.tour.holdsTimeline, false);
  assert.equal(r.demo.tour.cardOpen, false);
  assert.equal(r.w.OrbitApprovalSubmission, r.approvalCore);
  assert.ok(r.messages.some((m) => m.type === 'demo_tour_skipped'));
});

test('demo approval adapter is scoped to #144 and never enables Electron gating', async (t) => {
  const r = runtime(); t.after(() => { r.demo.tour.skip(); r.dom.window.close(); }); await settle();
  const other = r.demo.state.Q.find(9002);
  const result = await r.w.OrbitApprovalSubmission.submitApproval({ url: `/queue/acme-api/${other.queueRowId}/approve`, init: { method: 'POST' } });
  assert.equal(result.outcome, 'rejected');
  assert.equal(other.section, 'approval');
  assert.equal(r.w.orbit, undefined);
});

test('Escape inside a dynamically mounted Studio iframe closes the parent tour', async (t) => {
  const r = runtime(); t.after(() => r.dom.window.close()); await settle();
  const frame = r.d.createElement('iframe'); r.d.body.append(frame); await settle();
  frame.contentDocument.dispatchEvent(new frame.contentWindow.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(r.d.getElementById('orbit-demo-tour'), null);
  assert.equal(r.demo.tour.cardOpen, false);
  assert.equal(r.w.OrbitApprovalSubmission, r.approvalCore);
});

test('clean capture and phone never render tour; standalone offers opt-in and Skip cleans it', async (t) => {
  for (const options of [{ clean: true }, { mobile: true }, { auto: false }]) {
    const r = runtime(options); t.after(() => r.dom.window.close()); await settle();
    if (options.auto === false) {
      assert.equal(r.demo.tour.active, false);
      assert.match(r.d.querySelector('.odt-chip').textContent, /Take the 5-stop tour.*Explore on my own/);
      r.d.querySelector('.odt-chip button').click(); await settle();
      r.d.querySelector('.odt-actions button:nth-child(2)').click();
      assert.equal(r.d.getElementById('orbit-demo-tour'), null);
    } else assert.equal(r.d.getElementById('orbit-demo-tour'), null);
  }
  const { mobileRuntimeScripts } = await import('../scripts/serve-demo.mjs');
  assert.ok(!(await mobileRuntimeScripts()).includes('tour.js'));
  const desktop = JSON.parse(read('demo/runtime/manifest.json'));
  assert.equal(desktop.scripts.indexOf('tour.js'), desktop.scripts.indexOf('demo-chrome.js') + 1);
});

test('host embed opts desktop into tour, propagates clean and rejects external navigation', () => {
  const code = require('esbuild').transformSync(read('landing/src/lib/demo-embed.ts'), { loader: 'ts', format: 'cjs' }).code;
  const context = vm.createContext({ module: { exports: {} }, URL }); vm.runInContext(code, context);
  const h = context.module.exports;
  assert.match(h.frameSrc('https://demo.example/', 'desktop'), /tour=1/);
  assert.doesNotMatch(h.frameSrc('https://demo.example/', 'phone'), /tour=1/);
  assert.equal(h.frameSrc('https://demo.example/', 'desktop', true), 'https://demo.example/?clean=1#embed=1&scene=landing&ui=basic');
  for (const href of ['https://evil.example/', '//evil.example', '/\\evil.example', 'javascript:alert(1)', '/\n/evil.example', null]) assert.equal(h.demoNavigation(href, 'https://www.orbitdev.app'), null);
  assert.equal(h.demoNavigation('/install', 'https://www.orbitdev.app'), '/install');
  assert.equal(h.demoNavigation('/#join', 'https://www.orbitdev.app'), '/#join');
});

test('approval resumes after the parent hides and reveals the embed', async (t) => {
  const r = runtime(); t.after(() => { r.demo.tour.skip(); r.dom.window.close(); }); await settle();
  r.d.querySelector('.odt-primary').click(); await settle();
  const row = r.demo.state.Q.items.find((v) => v.project === 'acme-web' && Number(v.promptNumber) === 144);
  r.d.getElementById(`approve-btn-${row.queueRowId}`).click(); await settle(); r.flushFrame();
  r.advance(r.demo.scenario.timing.approveAt); assert.equal(row.section, 'running');
  const visibility = (type) => r.w.dispatchEvent(new r.w.MessageEvent('message', { source: r.w.parent, data: { source: 'orbit-site', type } }));
  visibility('orbit-demo:hidden');
  r.advance(r.demo.scenario.timing.shipAt); assert.equal(row.section, 'running');
  visibility('orbit-demo:visible');
  r.advance(r.demo.scenario.timing.shipAt); assert.equal(row.verdict, 'shipped');
  assert.equal(r.d.querySelector('.odt-primary').disabled, false);
});

test('pending approval stays actionable after 8 seconds and hide/show never lands another row', async (t) => {
  const r = runtime(); t.after(() => { r.demo.tour.skip(); r.dom.window.close(); }); await settle();
  r.d.querySelector('.odt-primary').click(); await settle(); r.flushFrame();
  const row = r.demo.state.Q.items.find((v) => v.project === 'acme-web' && Number(v.promptNumber) === 144);
  const visibility = (type) => r.w.dispatchEvent(new r.w.MessageEvent('message', { source: r.w.parent, data: { source: 'orbit-site', type } }));
  r.advance(7999); assert.equal(r.d.querySelector('.odt-help'), null);
  visibility('orbit-demo:hidden'); visibility('orbit-demo:visible');
  r.advance(1);
  assert.equal(row.section, 'approval'); assert.equal(r.calls.includes('approve'), false);
  assert.equal(r.demo.state.Q.items.filter((v) => Number(v.promptNumber) === 144).length, 1);
  assert.equal(r.d.querySelector('.odt-primary').disabled, true);
  assert.equal(r.d.querySelector('.odt-help').textContent, 'Approve it for me');
  r.d.querySelector('.odt-help').click(); await settle(); r.flushFrame();
  assert.equal(row.section, 'launchpad'); assert.equal(r.d.querySelector('.odt-help'), null);
  r.advance(r.demo.scenario.timing.shipAt);
  assert.equal(row.verdict, 'shipped'); assert.equal(r.d.querySelector('.odt-primary').disabled, false);
});

test('already shipped #144 gets a fresh approval row and the real Approve all handler works', async (t) => {
  const r = runtime({ shipped: true }); t.after(() => { r.demo.tour.skip(); r.dom.window.close(); }); await settle();
  const previous = r.demo.state.Q.items.find((v) => Number(v.promptNumber) === 144);
  r.d.querySelector('.odt-primary').click(); await settle(); r.flushFrame();
  const row = r.demo.state.Q.items.findLast((v) => v.project === 'acme-web' && Number(v.promptNumber) === 144);
  assert.notEqual(row.queueRowId, previous.queueRowId); assert.equal(previous.verdict, 'shipped');
  assert.equal(row.section, 'approval'); assert.equal(r.d.querySelector('.odt-primary').disabled, true);
  assert.equal(r.d.querySelector('.odt-card').hidden, false);
  r.d.getElementById('rp-approve-all-btn').click(); await settle(); r.flushFrame();
  assert.equal(row.section, 'launchpad'); assert.match(r.d.querySelector('.odt-card p').textContent, /queued/);
  r.advance(r.demo.scenario.timing.approveAt); assert.equal(row.section, 'running');
  r.advance(r.demo.scenario.timing.shipAt); assert.equal(row.verdict, 'shipped');
  assert.equal(r.d.querySelector('.odt-primary').disabled, false);
});

test('the actual host message handler checks origin, frame source, event names and step payloads', () => {
  const helpersCode = require('esbuild').transformSync(read('landing/src/lib/demo-embed.ts'), { loader: 'ts', format: 'cjs' }).code;
  const context = vm.createContext({ module: { exports: {} }, URL, URLSearchParams });
  vm.runInContext(helpersCode, context);
  Object.assign(context, context.module.exports);
  const listeners = {}, navigations = [], analytics = [];
  const frame = { style: {}, contentWindow: {}, addEventListener() {} };
  const full = {};
  const stage = { clientWidth: 1440, clientHeight: 900 };
  const progress = { max: 1, value: 0 };
  const root = { dataset: { base: 'https://demo.example/', mode: 'desktop' }, classList: { remove() {}, add() {}, contains: () => false }, querySelector: (selector) => selector === '[data-frame]' ? frame : selector === '[data-stage]' ? stage : selector === '[data-full]' ? full : selector === '[data-progress]' ? progress : { setAttribute() {} } };
  Object.assign(context, {
    document: { querySelectorAll: () => [root], addEventListener() {}, hidden: false },
    location: { search: '', origin: 'https://www.orbitdev.app', assign: (path) => navigations.push(path) },
    window: { posthog: { capture: (type, props) => analytics.push({ type, props }) } },
    ResizeObserver: class { observe() {} }, IntersectionObserver: class { observe() {} },
    addEventListener: (type, fn) => { listeners[type] = fn; }, matchMedia: () => ({ addEventListener() {} }),
  });
  const script = read('landing/src/components/LiveDemo.astro').match(/<script>\s*([\s\S]*?)<\/script>/)[1].replace(/import[^;]+;/, '');
  vm.runInContext(require('esbuild').transformSync(script, { loader: 'ts' }).code, context);
  const send = (data, origin = 'https://demo.example', source = frame.contentWindow) => listeners.message({ origin, source, data });
  send({ type: 'orbit-demo:progress', loaded: 20, total: 100 }, 'https://evil.example');
  assert.equal(progress.value, 0);
  send({ type: 'orbit-demo:progress', loaded: 101, total: 100 });
  assert.equal(progress.value, 0);
  send({ type: 'orbit-demo:progress', loaded: 20, total: 100 });
  assert.equal(progress.value, 20); assert.equal(progress.max, 100);
  send({ type: 'orbit-demo:ready' }); assert.equal(progress.value, 100);
  send({ type: 'orbit-demo:navigate', href: '/install' }, 'https://evil.example');
  send({ type: 'orbit-demo:navigate', href: '/install' }, undefined, {});
  send({ type: 'orbit-demo:navigate', href: '//evil.example/' });
  assert.deepEqual(navigations, []);
  send({ type: 'orbit-demo:navigate', href: '/#join' }); assert.deepEqual(navigations, ['/#join']);
  send({ type: 'demo_tour_step', n: 2 }, 'https://evil.example');
  send({ type: 'demo_tour_step', n: 6 }); send({ type: 'demo_tour_step', n: '2' });
  send({ type: 'arbitrary_event' }); assert.deepEqual(analytics, []);
  send({ type: 'demo_tour_step', n: 2 }); send({ type: 'demo_tour_skipped' });
  assert.equal(analytics.length, 2); assert.equal(analytics[0].props.n, 2);
  assert.equal(full.href, '/demo/full?view=desktop#tour-stop=2');
  send({ type: 'demo_tour_step', n: 4 }, 'https://evil.example');
  assert.equal(full.href, '/demo/full?view=desktop#tour-stop=2');
});

const intersects = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
for (const [width, height] of [[1440, 900], [1920, 1080]]) {
  test(`synthetic layout ${width}x${height}: every stop keeps markers and cards clear, including the approval lifecycle`, async (t) => {
    const r = runtime({ width, height });
    t.after(() => { r.demo.tour.skip(); r.dom.window.close(); });
    const selectors = ['.rp-pipeline-header', '[id^="approve-btn-"]', '.sb-row', '#coord-mode-btn-sessions', '#coord-mode-btn-image-studio'];
    const next = async () => { r.d.querySelector('.odt-primary').click(); await settle(); r.flushFrame(); };
    await settle(); r.flushFrame();
    for (let stop = 1; stop <= 5; stop++) {
      const target = r.d.querySelector(selectors[stop - 1]);
      // Model a full-width pipeline header and #144 row, plus the real 28px icon.
      if (stop === 1) r.rects.set(target, r.rectangle(60, 100, width - 60, 48));
      const row = r.d.querySelector('.rp-pipeline-card');
      if (stop === 2) {
        r.rects.set(row, r.rectangle(60, 220, width - 60, 110));
        r.rects.set(target, r.rectangle(width - 80, 240, 28, 28));
      }
      r.flushFrame();
      const rings = [...r.d.querySelectorAll('.odt-ring:not([hidden])')];
      assert.equal(rings.length, 1);
      const tr = target.getBoundingClientRect(), mr = rings[0].getBoundingClientRect();
      const card = r.d.querySelector('.odt-card'), cr = card.getBoundingClientRect();
      assert.equal(card.hidden, false);
      assert.equal(intersects(mr, tr), false, `stop ${stop} marker misses target`);
      assert.equal(intersects(cr, tr), false, `stop ${stop} card misses target`);
      assert.equal(intersects(cr, mr), false, `stop ${stop} card misses marker`);
      assert.equal(rings[0].style.pointerEvents, 'none');
      assert.ok(cr.left >= 12 && cr.right <= width - 12 && cr.top >= 12 && cr.bottom <= height - 12);
      assert.equal(r.d.querySelectorAll('[data-demo-tour-target]').length, 1);
      if (stop === 2) {
        assert.equal(intersects(cr, row.getBoundingClientRect()), false);
        assert.ok(cr.top > row.getBoundingClientRect().bottom);
        assert.equal(r.d.querySelector('.odt-approve').textContent, 'Approve');
        // A DOM dispatch with centre coordinates exercises the real dashboard handler;
        // this is not browser hit testing (live browser verification is disabled).
        target.dispatchEvent(new r.w.MouseEvent('click', { bubbles: true, clientX: tr.left + tr.width / 2, clientY: tr.top + tr.height / 2 }));
        await settle(); r.flushFrame();
        const item = r.demo.state.Q.items.findLast((v) => Number(v.promptNumber) === 144);
        assert.equal(item.section, 'launchpad');
        assert.equal(r.d.querySelector('.odt-approve'), null);
        r.advance(r.demo.scenario.timing.approveAt);
        assert.equal(item.section, 'running');
        r.advance(r.demo.scenario.timing.shipAt);
        assert.equal(item.verdict, 'shipped');
        assert.equal(intersects(card.getBoundingClientRect(), row.getBoundingClientRect()), false);
      }
      await next();
    }
    const final = r.d.querySelector('.odt-card');
    assert.equal(final.hidden, false);
    assert.equal(final.querySelectorAll('button').length, 1);
    assert.equal(final.querySelectorAll('a').length, 2);
    assert.equal(final.querySelector('.odt-primary').textContent, 'Download Orbit');
    assert.equal(final.getBoundingClientRect().left, (width - 310) / 2);
    assert.equal(final.getBoundingClientRect().top, (height - 240) / 2);
    assert.ok(r.calls.includes('home') && r.calls.includes('close-projects'));
  });
}

test('labelled approval button and closed-card marker delegate to the real control', async (t) => {
  for (const marker of [false, true]) {
    const r = runtime({ stop: 2 });
    t.after(() => { r.demo.tour.skip(); r.dom.window.close(); });
    await settle(); r.flushFrame();
    if (marker) {
      r.d.querySelector('.odt-card').hidden = true;
      r.rects.set(r.d.querySelector('.rp-pipeline-card'), r.rectangle(0, 0, 1440, 900));
      r.flushFrame();
      assert.equal(r.d.querySelectorAll('.odt-ring')[1].style.pointerEvents, 'auto');
      r.d.querySelectorAll('.odt-ring')[1].click();
    } else r.d.querySelector('.odt-approve').click();
    await settle(); r.flushFrame();
    assert.equal(r.calls.filter((v) => v === 'approve').length, 1);
    assert.equal(r.demo.state.Q.items.findLast((v) => Number(v.promptNumber) === 144).section, 'launchpad');
  }
});

test('full-screen hash resumes each requested stop without emitting stop 1', async (t) => {
  const code = require('esbuild').transformSync(read('landing/src/lib/demo-embed.ts'), { loader: 'ts', format: 'cjs' }).code;
  const context = vm.createContext({ module: { exports: {} }, URL }); vm.runInContext(code, context);
  for (const stop of [2, 3, 4, 5, 6]) {
    const src = context.module.exports.frameSrc('https://demo.example/', 'desktop', false, stop);
    assert.equal(new URLSearchParams(new URL(src).hash.slice(1)).get('tour-stop'), String(stop));
    const r = runtime({ stop }); t.after(() => { r.demo.tour.skip(); r.dom.window.close(); });
    await settle(); r.flushFrame();
    assert.deepEqual(r.messages.filter((m) => m.type === 'demo_tour_step').map((m) => m.n), stop === 6 ? [] : [stop]);
    assert.match(r.d.querySelector('.odt-label').textContent, stop === 6 ? /TOUR COMPLETE/ : new RegExp(`STOP ${stop}`));
  }
});

test('project Status uses side-by-side layout only with 700 logical pixels free', async (t) => {
  for (const freeWidth of [699, 700, 820]) {
    const r = runtime({ stop: 3, freeWidth }); t.after(() => { r.demo.tour.skip(); r.dom.window.close(); });
    await settle();
    const project = r.calls.find((v) => v?.slug === 'acme-web');
    if (freeWidth < 700) { assert.equal(project.opts.maximize, true); assert.ok(r.calls.includes('close-pipeline')); }
    else assert.equal(project.opts.rect.width, freeWidth);
    r.d.querySelector('.odt-primary').click(); await settle();
    assert.ok(r.calls.includes('pipeline') && r.calls.includes('sessions-live'));
  }
});

test('offered tour leaves the existing timeline running at a slower pace', async (t) => {
  const r = runtime({ auto: false }); t.after(() => { r.demo.tour.skip(); r.dom.window.close(); });
  await settle();
  assert.equal(r.demo.tour.holdsTimeline, false);
  assert.equal(r.demo.tour.offered, true);
  const item = r.demo.state.Q.items.find((v) => v.section === 'approval');
  r.demo.scenario.play({ intro: true });
  r.advance(r.demo.scenario.timing.approveAt);
  assert.equal(item.section, 'approval');
  r.advance(r.demo.scenario.timing.approveAt * 2);
  assert.equal(item.section, 'launchpad');
  r.d.querySelector('.odt-chip button').click(); await settle();
  assert.equal(r.demo.scenario.started, false);
});


test('card placement tries below, above, right and left without covering a target', async (t) => {
  const r = runtime(); t.after(() => { r.demo.tour.skip(); r.dom.window.close(); }); await settle();
  const target = r.d.querySelector('.rp-pipeline-header');
  for (const [rect, direction] of [
    [r.rectangle(700, 100, 100, 36), 'below'],
    [r.rectangle(400, 750, 600, 36), 'above'],
    [r.rectangle(60, 100, 100, 700), 'right'],
    [r.rectangle(1320, 100, 100, 700), 'left'],
  ]) {
    r.rects.set(target, rect); r.flushFrame();
    const card = r.d.querySelector('.odt-card'), cr = card.getBoundingClientRect();
    assert.equal(card.hidden, false);
    assert.equal(intersects(cr, rect), false);
    if (direction === 'below') assert.ok(cr.top > rect.bottom);
    if (direction === 'above') assert.ok(cr.bottom < rect.top);
    if (direction === 'right') assert.ok(cr.left > rect.right);
    if (direction === 'left') assert.ok(cr.right < rect.left);
  }
});
