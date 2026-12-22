import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
function runtime(hash = '#embed=1', search = '') {
  const values = new Map([['orbit_pipeline_density', 'advanced']]);
  const events = new Map(), timers = new Map(), styles = [];
  let tick = 0, timerId = 0;
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const document = {
    baseURI: 'https://demo.example/', readyState: 'loading',
    head: { appendChild: (style) => styles.push(style) },
    documentElement: {}, body: { classList: { contains: () => false, add() {}, remove() {} } },
    createElement: () => ({}), getElementById: () => null,
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
  };
  const window = { parent: {}, fetch: async () => new Response('{}'), addEventListener: (name, fn) => events.set(name, fn) };
  const context = vm.createContext({
    window, document, location: { hash, search, origin: 'https://demo.example' },
    navigator: {}, localStorage: storage, sessionStorage: storage,
    URL, URLSearchParams, Response, EventTarget, Event, MessageEvent, console,
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, due: tick + ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    MutationObserver: class { observe() {} }, Element: class {}, HTMLIFrameElement: class {},
  });
  const load = (file) => vm.runInContext(read(`demo/runtime/${file}`), context);
  load('shim.js'); load('fixtures/index.js'); load('fixtures/queue.js'); load('scenario.js');
  const advance = (ms) => {
    const until = tick + ms;
    while (true) {
      const next = [...timers.entries()].filter(([, timer]) => timer.due <= until).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      tick = next[1].due; timers.delete(next[0]); next[1].fn();
    }
    tick = until;
  };
  return { context, demo: window.__demo, values, events, styles, load, advance };
}

test('hash flags set Basic before dashboard startup and override stored density', () => {
  const { demo, values, styles } = runtime('#embed=1&scene=landing&ui=basic');
  assert.equal(demo.options.scene, 'landing');
  assert.equal(demo.fixtures['GET /config/settings'].uiMode, 'basic');
  assert.equal(values.get('orbit_pipeline_density'), 'basic');
  assert.equal(values.get('orbit-sidebar-collapsed'), '1');
  assert.ok(styles.some((style) => style.textContent.includes('body:not([data-ui-mode])')));
  const advanced = runtime('#embed=1&scene=overview&ui=advanced', '?mode=basic');
  assert.equal(advanced.demo.options.uiMode, 'advanced');
  assert.equal(advanced.values.get('orbit_pipeline_density'), 'advanced');
});

test('landing only opens the pipeline and drives an approved prompt through running to shipped', async () => {
  const r = runtime();
  const calls = [];
  r.demo.ui.reset = async () => calls.push('reset');
  r.demo.ui.openPipeline = async () => calls.push('pipeline');
  r.demo.ui.openProject = async () => assert.fail('landing opened a project');
  r.context._applySidebarCollapsed = (collapsed) => calls.push(collapsed);
  r.context._rightPanels = ['cli', 'pipeline'];
  r.context.toggleRightPanel = (name) => calls.push(`close:${name}`);
  await r.demo.scenes.landing.run();
  assert.deepEqual(calls, ['reset', true, 'close:cli', 'pipeline']);
  const row = r.demo.state.Q.items.filter((item) => item.section === 'approval').sort((a, b) => a.queueRowId - b.queueRowId)[0];
  assert.ok(row);
  r.demo.scenario.play();
  r.advance(1500);
  assert.equal(row.section, 'launchpad');
  r.advance(5000);
  assert.equal(row.status, 'running');
  r.advance(4000);
  assert.equal(row.verdict, 'shipped');
  r.demo.scenario.pause();
  assert.equal(r.demo.scenario.started, false);
});

test('landing opens Acme Web on Status only with 700 logical pixels free', async () => {
  for (const width of [699, 700, 820]) {
    const r = runtime('#embed=1&scene=landing&ui=basic');
    let opened = null;
    r.demo.ui.reset = async () => {};
    r.demo.ui.openPipeline = async () => {};
    r.demo.ui.freeRect = () => ({ x: 14, y: 14, width, height: 700 });
    r.demo.ui.openProject = async (...args) => { opened = args; };
    await r.demo.scenes.landing.run();
    assert.equal(Boolean(opened), width >= 700);
    if (opened) { assert.equal(opened[0], 'acme-web'); assert.equal(opened[1], 'Status'); assert.equal(opened[2].rect.width, width); }
    assert.equal(r.demo.state.Q.items.some((row) => row.verdict === 'failed'), false);
  }
});

test('embedded timeline waits for the parent and pauses when hidden', () => {
  const r = runtime();
  r.load('demo-chrome.js');
  r.demo.state.ready = true;
  assert.equal(r.demo.scenario.started, false);
  const message = r.events.get('message');
  message({ source: {}, data: { source: 'orbit-site', type: 'orbit-demo:visible' } });
  assert.equal(r.demo.scenario.started, false);
  message({ source: r.context.window.parent, data: { source: 'orbit-site', type: 'orbit-demo:visible' } });
  assert.equal(r.demo.scenario.started, true);
  message({ source: r.context.window.parent, data: { source: 'orbit-site', type: 'orbit-demo:hidden' } });
  assert.equal(r.demo.scenario.started, false);
});

test('desktop selection ignores pointer type and clamps zoom at required widths', () => {
  const code = require('esbuild').transformSync(read('landing/src/lib/demo-embed.ts'), { loader: 'ts', format: 'cjs' }).code;
  const context = vm.createContext({ module: { exports: {} }, URL, matchMedia: (query) => ({ matches: query === '(max-width: 759px)' && context.width < 760 }) });
  vm.runInContext(code, context);
  const helpers = context.module.exports;
  for (const width of [760, 899, 900, 1440, 1920]) {
    context.width = width;
    assert.equal(helpers.detectMode(), 'desktop');
    const size = helpers.frameSize(width - 48, 900 - 124, 'desktop');
    const scale = Math.max(0.9, Math.min(1, (width - 48) / 1680));
    assert.equal(size.scale, scale);
    assert.equal(size.width, Math.max(1280, (width - 48) / scale));
    assert.equal(size.height * size.scale, 776);
  }
  context.width = 390;
  assert.equal(helpers.detectMode(), 'phone');
  assert.equal(helpers.detectMode('desktop'), 'desktop');
  assert.equal(helpers.detectMode('mobile'), 'phone');
  assert.equal(helpers.frameSrc('https://demo.example/', 'desktop'), 'https://demo.example/#embed=1&scene=landing&ui=basic&tour=1');
  assert.equal(helpers.frameSrc('https://demo.example/', 'phone'), 'https://demo.example/mobile/#embed=1&scene=landing&ui=basic');
});
