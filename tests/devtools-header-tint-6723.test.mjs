import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

import { _readLocalNodeIdentity } from '../src/routes/devtools.js';

const scratchDir = new URL('../.orbit/tmp/header-tint-6723/', import.meta.url);

function contrastRatio(firstHex, secondHex) {
  const luminance = (hex) => {
    const channels = String(hex).slice(1).match(/.{2}/g).map(value => parseInt(value, 16) / 255);
    const linear = channels.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const values = [luminance(firstHex), luminance(secondHex)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

async function loadHeaderTintModule() {
  const source = await readFile(new URL('../src/modules/header-tint.js', import.meta.url), 'utf8');
  const storage = new Map();
  const context = {
    globalThis: null,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  };
  context.globalThis = context;
  vm.runInNewContext(source, context, { filename: 'header-tint.js' });
  return { api: context.OrbitHeaderTint, storage };
}

test('header tint preference stays in renderer localStorage and defaults to Off', async () => {
  const { api, storage } = await loadHeaderTintModule();
  assert.equal(api.readStoredMode(), 'off');
  await api.apply('light-blue', { persist: true });
  assert.equal(storage.get(api.STORAGE_KEY), 'light-blue');
  assert.equal(api.readStoredMode(), 'light-blue');

  const moduleSource = await readFile(new URL('../src/modules/header-tint.js', import.meta.url), 'utf8');
  assert.doesNotMatch(moduleSource, /api\/settings|config\/settings|vault/i);
});

test('Auto mode maps the same node id to one curated palette entry across runs', async () => {
  const first = await loadHeaderTintModule();
  const second = await loadHeaderTintModule();
  const nodeId = 'node-machine-alpha';
  const firstIndex = first.api.stablePaletteIndex(nodeId);
  const secondIndex = second.api.stablePaletteIndex(nodeId);

  assert.equal(firstIndex, secondIndex);
  assert.ok(firstIndex >= 0 && firstIndex < first.api.AUTO_PALETTE.length);
  assert.deepEqual(
    JSON.parse(JSON.stringify(first.api.resolvedTint('auto', nodeId, 'light'))),
    JSON.parse(JSON.stringify(second.api.resolvedTint('auto', nodeId, 'light'))),
  );
  assert.notEqual(first.api.resolvedTint('auto', nodeId, 'light').background, first.api.resolvedTint('auto', nodeId, 'dark').background);
});

test('Off resolves to no tint and manual light blue has legible theme variants', async () => {
  const { api } = await loadHeaderTintModule();
  assert.equal(api.resolvedTint('off', 'node', 'light'), null);
  assert.equal(api.resolvedTint('light-blue', 'node', 'light').background, '#BFDBFE');
  assert.equal(api.resolvedTint('light-blue', 'node', 'dark').background, '#1E3A5F');
  assert.equal(api.AUTO_PALETTE.length, 5);
  for (const palette of [...api.AUTO_PALETTE, {
    light: api.resolvedTint('light-blue', 'node', 'light'),
    dark: api.resolvedTint('light-blue', 'node', 'dark'),
  }]) {
    for (const theme of ['light', 'dark']) {
      assert.match(palette[theme].background, /^#[0-9A-F]{6}$/);
      assert.ok(
        contrastRatio(palette[theme].background, palette[theme].foreground) >= 7,
        `${palette.id || 'manual light blue'} ${theme} theme must retain enhanced text contrast`,
      );
    }
  }
});

test('local node identity reads the machine-only node_id file without config fallback', async () => {
  await mkdir(scratchDir, { recursive: true });
  const nodeFile = new URL('node_id', scratchDir);
  await writeFile(nodeFile, 'node-local-6723\n', 'utf8');
  assert.deepEqual(_readLocalNodeIdentity(nodeFile), { ok: true, nodeId: 'node-local-6723' });

  await rm(nodeFile, { force: true });
  assert.deepEqual(_readLocalNodeIdentity(nodeFile), { ok: false, error: 'Local node identity file not found' });
  await rm(scratchDir, { recursive: true, force: true });
});

test('dashboard exposes the control only inside General settings and scopes CSS to the app header', async () => {
  const [dashboard, css, routes, settings, searchIndex] = await Promise.all([
    readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    readFile(new URL('../src/dashboard.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/routes/devtools.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/settings.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/settings-search-index.js', import.meta.url), 'utf8'),
  ]);

  const devToolsStart = dashboard.indexOf('function renderDevToolsView');
  const devToolsEnd = dashboard.indexOf('var _dtApiCostsExpanded', devToolsStart);
  const devToolsRenderer = dashboard.slice(devToolsStart, devToolsEnd);
  const generalStart = dashboard.indexOf('function renderGeneralSettings');
  const generalEnd = dashboard.indexOf('function resetDismissedPatterns', generalStart);
  const generalRenderer = dashboard.slice(generalStart, generalEnd);
  assert.doesNotMatch(devToolsRenderer, /dt-machine-header-tint/);
  assert.match(generalRenderer, /id="general-appearance"[\s\S]*Machine Header Tint/);
  assert.match(generalRenderer, /id="dt-machine-header-tint"/);
  assert.match(generalRenderer, /Off[\s\S]*Light blue[\s\S]*Auto \(per node\)/);
  assert.match(settings, /general-appearance[\s\S]*OrbitHeaderTint\.syncSettingsControl/);
  assert.match(searchIndex, /general-machine-header-tint[\s\S]*header tint[\s\S]*remote session tint/);
  assert.match(css, /#electron-titlebar\[data-machine-header-tint\]/);
  assert.doesNotMatch(css, /(?:body|#sidebar|\.project-card)\[data-machine-header-tint\]/);
  const nodeIdentityRoute = routes.match(/app\.get\('\/api\/devtools\/node-identity',[^\n]+/u)?.[0] || '';
  assert.match(nodeIdentityRoute, /requireLocalhostOrToken/);
  assert.doesNotMatch(nodeIdentityRoute, /requireDevToolsMode/);
});
