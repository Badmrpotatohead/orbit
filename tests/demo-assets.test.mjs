import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { demoBootHtml, lazyGroups } from '../scripts/demo-boot.mjs';
const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('cache warming skips Save-Data/2g and creates one hidden frame per mode', (t) => {
  const dom = new JSDOM('<body></body>', { url: 'https://site.example/' });
  t.after(() => dom.window.close());
  const navigator = { connection: { saveData: true, effectiveType: '4g' } };
  const context = vm.createContext({ document: dom.window.document, navigator, URL, matchMedia: () => ({ matches: false }), module: { exports: {} } });
  vm.runInContext(require('esbuild').transformSync(read('landing/src/lib/demo-cache.ts'), { loader: 'ts', format: 'cjs' }).code, context);
  const warm = () => context.module.exports.warmCache('https://demo.example/');
  warm(); assert.equal(dom.window.document.querySelectorAll('iframe').length, 0);
  navigator.connection.saveData = false; navigator.connection.effectiveType = '2g';
  warm(); assert.equal(dom.window.document.querySelectorAll('iframe').length, 0);
  navigator.connection.effectiveType = '4g'; warm(); warm();
  const frames = dom.window.document.querySelectorAll('iframe');
  assert.equal(frames.length, 1); assert.equal(frames[0].hidden, true);
  assert.equal(frames[0].src, 'https://demo.example/prefetch.html#kind=desktop');
});

test('demo render defers heavy tags and onboarding media and leaves desktop source intact', () => {
  const original = read('src/dashboard.html');
  const html = demoBootHtml(original);
  for (const url of Object.values(lazyGroups).flat()) {
    assert.equal(html.includes(`src="${url}"`), false, url);
    assert.equal(html.includes(`href="${url}"`), false, url);
  }
  assert.ok(original.includes('src="/vendor/xterm.js"'));
  assert.ok(html.includes('data-demo-src="assets/images/orbit-pass16-v2-deepgreen.png"'));
  assert.ok(html.includes('/demo-runtime/fonts/fonts.css'));
  assert.ok(html.includes("__demoAssets.loaded('terminal')"));
  assert.ok(html.includes("classList.remove('compact-titlebar')"));
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/.test(match[1]) || !match[2].trim()) continue;
    require('esbuild').transformSync(match[2], { loader: 'js' });
  }
});

test('first-use dependencies are ordered, single-flight and retry after failure; late routes precede the catch-all', async (t) => {
  const dom = new JSDOM('<head></head><body></body>', { url: 'https://demo.example/#embed=1', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window, queued = [];
  w.IntersectionObserver = class { observe() {} unobserve() {} };
  w.fetch = async () => ({ json: async () => ({ desktop: [] }) });
  w.__demo = { _routes: [], route(method, pattern, handler) { this._routes.push({ method, pattern, handler }); } };
  w.document.head.appendChild = (el) => { queued.push(el); return el; };
  w.eval(read('demo/runtime/assets.js'));
  w.__demo.route('*', /.*/, () => undefined);
  const load = w.__demoAssets.load('terminal');
  assert.equal(w.__demoAssets.load('terminal'), load);
  for (const url of lazyGroups.terminal) {
    await Promise.resolve(); await Promise.resolve();
    const el = queued.shift();
    assert.equal(new URL(el.src || el.href).pathname, url);
    el.onload();
  }
  await load;
  assert.equal(w.__demoAssets.loaded('terminal'), true);
  const failed = w.__demoAssets.load('diff');
  queued.shift().onerror();
  await assert.rejects(failed, /Demo asset failed/);
  assert.equal(w.__demoAssets.loaded('diff'), false);
  const retry = w.__demoAssets.load('diff');
  queued.shift().onload(); await Promise.resolve(); await Promise.resolve();
  queued.shift().onload(); await retry;
  w.__demo.route('GET', /sessions/, () => ({ ok: true }));
  assert.equal(w.__demo._routes[0].method, 'GET');
  assert.equal(w.__demo._routes[1].method, '*');
});
