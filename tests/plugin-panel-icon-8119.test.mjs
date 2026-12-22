// #8119 — each plugin shows its own sidebar icon: manifest panel.iconImage
// (validated to stay inside the plugin folder), then panel.icon, then generic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  initPluginLoader,
  resetPluginLoaderForTests,
  whenPluginsSettled,
  panelIconImageUrl,
} from '../src/plugins/plugin-loader.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLED_DIR = join(REPO_ROOT, 'defaults', 'plugins');

test('panelIconImageUrl serves an image inside the plugin folder and rejects anything that escapes it', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-plugin-icon-'));
  try {
    const dir = join(root, 'my-plugin');
    mkdirSync(join(dir, 'img'), { recursive: true });
    writeFileSync(join(dir, 'icon.png'), 'png');
    writeFileSync(join(dir, 'img', 'mark.svg'), '<svg/>');
    writeFileSync(join(root, 'outside.png'), 'png');
    writeFileSync(join(dir, 'notes.txt'), 'text');

    assert.equal(panelIconImageUrl('my-plugin', dir, { iconImage: 'icon.png' }), '/plugins/my-plugin/icon.png');
    assert.equal(panelIconImageUrl('my-plugin', dir, { iconImage: 'img/mark.svg' }), '/plugins/my-plugin/img/mark.svg');
    assert.equal(panelIconImageUrl('my-plugin', dir, { iconImage: './icon.png' }), '/plugins/my-plugin/icon.png');
    for (const bad of ['../outside.png', 'img/../../outside.png', join(root, 'outside.png'), '/etc/x.png', '\\\\server\\share\\x.png',
      'https://evil.example/x.png', 'data:image/png;base64,AAAA', 'notes.txt', 'missing.png', '', null, 42]) {
      assert.equal(panelIconImageUrl('my-plugin', dir, { iconImage: bad }), null, `must reject ${String(bad)}`);
    }
    assert.equal(panelIconImageUrl('my-plugin', dir, {}), null);
    assert.equal(panelIconImageUrl('my-plugin', dir, null), null);
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows temp lock */ }
  }
});

test('/api/plugins/panels passes iconImage through for Reach and keeps Material names for the others', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-plugin-panels-'));
  const routes = {};
  resetPluginLoaderForTests();
  initPluginLoader({
    app: { get(path, ...h) { routes[path] = h[h.length - 1]; }, post() {}, delete() {}, use() {}, patch() {} },
    config: { projects: {} },
    broadcastEvent() {},
    registerPluginTool() {},
  }, {
    orbitHome: home,
    bundledDir: BUNDLED_DIR,
    awaitVaultReady: async () => ({ ok: true }),
    getSecret: () => null,
  });
  try {
    await whenPluginsSettled(5000);
    assert.equal(typeof routes['/api/plugins/panels'], 'function');
    let body = null;
    routes['/api/plugins/panels']({}, { json(v) { body = v; } });
    const byId = Object.fromEntries(body.map((p) => [p.id, p]));
    assert.equal(byId['orbit-reach'].iconImage, '/plugins/orbit-reach/reach-icon.png');
    assert.equal(byId['orbit-reach'].tooltip, 'Reach');
    if (byId['orbit-discord']) {
      assert.equal(byId['orbit-discord'].icon, 'forum');
      assert.equal(byId['orbit-discord'].iconImage, null);
    }
    const icons = body.map((p) => p.iconImage || p.icon);
    assert.equal(new Set(icons).size, icons.length, 'every bundled plugin gets a distinct icon');
  } finally {
    resetPluginLoaderForTests();
    try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows temp lock */ }
  }
});

test('the dashboard renders iconImage, then a Material name, then the puzzle piece, and checks subset glyphs', () => {
  const html = readFileSync(join(REPO_ROOT, 'src', 'dashboard.html'), 'utf8');
  const at = html.indexOf('function _pluginIconHtml(');
  const fn = html.slice(at, html.indexOf('\n}\n', at));
  assert.match(fn, /panel\.iconImage/);
  assert.match(fn, /material-symbols-rounded/);
  assert.match(fn, /_pluginPuzzleSvg\(s\)/);
  assert.match(html, /function _pluginCheckIconGlyphs\(/);
  const strip = html.slice(html.indexOf('function _pluginTrayRenderStrip('), html.indexOf('function _pluginTrayDiscordShellHtml('));
  assert.match(strip, /_pluginCheckIconGlyphs\(strip\)/);
  const settings = readFileSync(join(REPO_ROOT, 'src', 'modules', 'settings.js'), 'utf8');
  assert.match(settings, /_pluginIconHtml\(pluginPanel, 18\)/);
});
