import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/modules/working-copies-settings.js', import.meta.url), 'utf8');
class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.style = {}; this.events = {}; this.attributes = {}; this.isConnected = true; this.textContent = ''; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; this.textContent = ''; }
  addEventListener(event, listener) { this.events[event] = listener; }
  setAttribute(name, value) { this.attributes[name] = value; }
  click() { return this.events.click?.(); }
}
const flatten = root => [root, ...root.children.flatMap(flatten)];
const text = root => flatten(root).map(node => node.textContent).join('\n');
const find = (root, label) => flatten(root).find(node => node.tag === 'button' && node.textContent === label);
const flush = () => new Promise(resolve => setImmediate(resolve));

test('Settings review names selected copies, distinguishes sizes and exclusions, and keeps locked results visible', async () => {
  const root = new Element('div');
  const inventory = { copies: [
    { name: 'Working copy 1', path: '/copies/one', eligible: true, logicalBytes: 4096, reclaimableBytes: 1024, message: 'Ready to remove.' },
    { name: 'Working copy 2', path: '/copies/<saved>', eligible: false, logicalBytes: 8192, reclaimableBytes: 2048,
      legacy: true, message: 'Contains unfinished work. It will be kept.' },
  ], inUse: 0, readyToRemove: 1, logicalBytes: 12288, reclaimableBytes: 3072, measurementNote: 'Shared hardlinked files are excluded.' };
  const requests = [];
  const window = {};
  vm.runInNewContext(source, { window, document: { createElement: tag => new Element(tag) },
    fetch: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, json: async () => options?.method === 'POST'
        ? { removed: 0, kept: 1, results: [{ path: '/copies/one', removed: false, message: 'Locked by another program.' }] }
        : inventory };
    } });
  window.WorkingCopiesSettings.mount({ root, slug: 'my project' });
  await flush();
  assert.match(text(root), /2 copies: 0 in use, 1 ready to remove/);
  assert.match(text(root), /Total logical size: 12.0 KB. Private disk allocation: 3.0 KB/);
  assert.match(text(root), /older location/);
  assert.equal(flatten(root).some(node => node.innerHTML), false);
  find(root, 'Review space to free').click();
  assert.match(text(root), /Space you can free: 1.0 KB/);
  assert.match(text(root), /Working copy 1 — \/copies\/one/);
  assert.match(text(root), /Working copy 2: Contains unfinished work/);
  assert.match(text(root), /Your project and active run will stay unchanged/);
  find(root, 'Cancel').click();
  assert.equal(requests.length, 1);
  find(root, 'Review space to free').click();
  await find(root, 'Remove 1 copies').click();
  assert.equal(requests[1].url, '/api/working-copies/my%20project/remove');
  assert.deepEqual(JSON.parse(requests[1].options.body), { confirm: true, paths: ['/copies/one'] });
  assert.match(text(root), /0 copies removed. 2 kept/);
  assert.match(text(root), /Locked by another program/);
});

test('unavailable inventory displays a retry and an explicit reason', async () => {
  const root = new Element('div'), window = {};
  vm.runInNewContext(source, { window, document: { createElement: tag => new Element(tag) },
    fetch: async () => ({ ok: false, json: async () => ({ error: 'Disk unavailable.' }) }) });
  window.WorkingCopiesSettings.mount({ root, slug: 'fixture' });
  await flush();
  assert.match(text(root), /Working copies could not be checked: Disk unavailable/);
  assert.ok(find(root, 'Try again'));
});

test('static UI wiring uses the Project Settings handoff primitives and theme variables in light and dark', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /_psmSectionHeader\("Orbit's working copies"\)/);
  assert.match(dashboard, /WorkingCopiesSettings\?\.mount\(/);
  assert.match(dashboard, /<script src="modules\/working-copies-settings.js"><\/script>/);
  assert.match(source, /psm-pill-btn/);
  assert.match(source, /psm-toggle-row/);
  assert.doesNotMatch(source, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  // The changed fragment inherits PSM's shared parchment variables. The same
  // existing variables are defined for both theme selectors; no local override.
  const tokens = readFileSync(new URL('../src/theme-tokens.css', import.meta.url), 'utf8');
  assert.ok((tokens.match(/--parchment-background:/g) || []).length >= 2);
  for (const match of dashboard.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*\btype=["']module["'])[^>]*>([\s\S]*?)<\/script>/g)) {
    if (match[1].trim().startsWith('{')) continue;
    new vm.Script(match[1]);
  }
});
