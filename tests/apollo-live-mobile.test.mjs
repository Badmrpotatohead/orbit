import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'defaults', 'plugins', 'orbit-apollo-live');
const req = createRequire(import.meta.url);
const { JSDOM } = req('jsdom');
const html = readFileSync(join(dir, 'mobile.html'), 'utf8');
const mobileScript = readFileSync(join(dir, 'mobile.js'), 'utf8');
const swScript = readFileSync(join(dir, 'sw.js'), 'utf8');
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.webmanifest'), 'utf8'));

test('mobile surface shares the authenticated panel controls and installs only its own scope', async () => {
  const dom = new JSDOM(html, { url: 'http://localhost/plugins/orbit-apollo-live/mobile.html', runScripts: 'outside-only' });
  const registrations = [];
  Object.defineProperty(dom.window.navigator, 'serviceWorker', { value: { register: async (...args) => { registrations.push(args); } } });
  try {
    dom.window.eval(mobileScript);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(registrations.map(([script, options]) => [script, options.scope]), [['./sw.js', './']]);
    assert.ok(dom.window.document.getElementById('kill'));
    assert.ok(dom.window.document.getElementById('actions'));
    assert.ok(dom.window.document.getElementById('calendar'));
    assert.ok(dom.window.document.getElementById('import-evidence'));
    assert.match(html, /connect-src 'self'/);
    assert.doesNotMatch(html, /<(?:script|link)[^>]+(?:src|href)="https?:/i);
    assert.equal(manifest.start_url, './mobile.html');
    assert.equal(manifest.scope, './');
    Object.defineProperty(dom.window.navigator, 'onLine', { configurable: true, value: false });
    dom.window.dispatchEvent(new dom.window.Event('offline'));
    assert.equal(dom.window.document.getElementById('mobile-connectivity').hidden, false);
  } finally { dom.window.close(); }
});

test('service worker ignores API calls and stores only named static shell GETs', async () => {
  const listeners = new Map();
  const cacheWrites = [];
  const cached = { ok: true, source: 'cache' };
  const cache = { put: async (request) => { cacheWrites.push(request.url); } };
  let shouldFail = false;
  const context = {
    URL, Set, Request,
    self: { registration: { scope: 'https://orbit.example/plugins/orbit-apollo-live/' },
      clients: { claim: async () => {} }, addEventListener: (name, handler) => listeners.set(name, handler) },
    caches: { open: async () => cache, match: async () => cached, keys: async () => [], delete: async () => true },
    fetch: async (request) => { if (shouldFail) throw new Error('offline');
      const href = typeof request === 'string' ? request : request.url;
      const type = href.endsWith('.html') ? 'text/html' : href.endsWith('.css') ? 'text/css'
        : href.endsWith('.webmanifest') ? 'application/manifest+json' : 'text/javascript';
      return { ok: true, redirected: false, headers: { get: () => type }, clone() { return this; } };
    },
  };
  runInNewContext(swScript, context);
  const installWaits = [];
  listeners.get('install')({ waitUntil: (promise) => installWaits.push(promise) });
  await Promise.all(installWaits);
  assert.equal(cacheWrites.length, 6);
  assert.equal(cacheWrites.every((url) => url.startsWith('https://orbit.example/plugins/orbit-apollo-live/')), true);
  cacheWrites.length = 0;
  const intercepted = [];
  const dispatch = (url, method = 'GET') => {
    const event = { request: { url, method }, respondWith: (promise) => intercepted.push(promise) };
    listeners.get('fetch')(event);
  };
  dispatch('https://orbit.example/api/plugins/orbit-apollo-live/call-tool');
  dispatch('https://orbit.example/plugins/orbit-apollo-live/mobile.html', 'POST');
  assert.equal(intercepted.length, 0);
  dispatch('https://orbit.example/plugins/orbit-apollo-live/mobile.html');
  await intercepted.pop();
  assert.deepEqual(cacheWrites, ['https://orbit.example/plugins/orbit-apollo-live/mobile.html']);
  shouldFail = true;
  dispatch('https://orbit.example/plugins/orbit-apollo-live/mobile.html');
  assert.equal(await intercepted.pop(), cached);
  assert.equal(cacheWrites.length, 1);
});
