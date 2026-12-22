import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  loadPluginHistory,
  recordActivePlugin,
  findMissingPreviouslyActivePlugins,
} from '../src/plugins/plugin-registry.js';
import {
  seedFirstPartyPlugins,
  resolveBundledPluginsDir,
  listBundledPluginIds,
} from '../src/plugins/plugin-seed.js';
import {
  backupPluginData,
  restoreLatestPluginData,
  findLatestPluginDataBackup,
} from '../src/plugins/plugin-data-backup.js';
import {
  initPluginLoader,
  resetPluginLoaderForTests,
  getLoadedPlugins,
  getPluginWarnings,
  whenPluginsSettled,
  vaultNotReadyReason,
  disabledByFlagReason,
  missingDirectoryReason,
  DISABLED_BY_FLAG_REASON,
} from '../src/plugins/plugin-loader.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLED_PLUGINS = join(REPO_ROOT, 'defaults', 'plugins');

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'orbit-plugin-durability-'));
}

function fakeApp() {
  return {
    get() {},
    post() {},
    delete() {},
    use() {},
  };
}

function host() {
  return { app: fakeApp(), config: { projects: {} }, broadcastEvent() {}, registerPluginTool() {} };
}

const loaderRequire = createRequire(join(REPO_ROOT, 'src/plugins/plugin-loader.js'));

function closePluginDb(pluginDir) {
  const dbPath = join(pluginDir, 'db.js');
  if (!existsSync(dbPath)) return;
  try { loaderRequire(dbPath).closeDb(); } catch { /* not opened */ }
  try { delete loaderRequire.cache[loaderRequire.resolve(dbPath)]; } catch { /* ignore */ }
  try { delete loaderRequire.cache[loaderRequire.resolve(join(pluginDir, 'index.js'))]; } catch { /* ignore */ }
}

function cleanupHome(home) {
  closePluginDb(join(home, 'plugins', 'orbit-discord'));
  closePluginDb(join(home, 'work-plugin'));
  resetPluginLoaderForTests();
  try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows may keep a temp lock */ }
}

test('bundled first-party orbit-discord is in the repo', () => {
  assert.ok(existsSync(join(BUNDLED_PLUGINS, 'orbit-discord', 'manifest.json')));
  assert.ok(existsSync(join(BUNDLED_PLUGINS, 'orbit-discord', 'index.js')));
  assert.ok(existsSync(join(BUNDLED_PLUGINS, 'orbit-discord', 'db.js')));
  assert.equal(listBundledPluginIds(BUNDLED_PLUGINS).includes('orbit-discord'), true);
  const resolved = resolveBundledPluginsDir();
  assert.ok(existsSync(join(resolved, 'orbit-discord', 'manifest.json')), resolved);
});

test('seed copies a missing plugin and never overwrites an existing directory', () => {
  const home = tempHome();
  const pluginsDir = join(home, 'plugins');
  const first = seedFirstPartyPlugins({ pluginsDir, bundledDir: BUNDLED_PLUGINS });
  assert.ok(first.includes('orbit-discord'));
  const dest = join(pluginsDir, 'orbit-discord');
  assert.ok(existsSync(join(dest, 'manifest.json')));
  writeFileSync(join(dest, 'USER-MARKER'), 'keep-me');
  const second = seedFirstPartyPlugins({ pluginsDir, bundledDir: BUNDLED_PLUGINS });
  assert.deepEqual(second, []);
  assert.equal(readFileSync(join(dest, 'USER-MARKER'), 'utf8'), 'keep-me');
  assert.ok(existsSync(pluginsDir));
  rmSync(home, { recursive: true, force: true });
});

test('plugin history survives a plugins-directory wipe and names the missing plugin', () => {
  const home = tempHome();
  recordActivePlugin(home, { id: 'orbit-discord', name: 'Discord', version: '1.1.0' });
  recordActivePlugin(home, { id: 'acme-notes', name: 'Acme Notes', version: '0.2.0' });
  assert.ok(existsSync(join(home, 'plugin-history.json')));
  rmSync(join(home, 'plugins'), { recursive: true, force: true });
  const missing = findMissingPreviouslyActivePlugins(home, []);
  const ids = missing.map((entry) => entry.id).sort();
  assert.deepEqual(ids, ['acme-notes', 'orbit-discord']);
  assert.equal(missing.find((entry) => entry.id === 'acme-notes').name, 'Acme Notes');
  rmSync(home, { recursive: true, force: true });
});

test('plugin data.db is backed up under ~/.orbit/backups/plugins and restore never overwrites live data', () => {
  const home = tempHome();
  const pluginsDir = join(home, 'plugins', 'orbit-discord');
  mkdirSync(pluginsDir, { recursive: true });
  const live = join(pluginsDir, 'data.db');
  writeFileSync(live, 'first-generation');
  const backupsRoot = join(home, 'backups');
  const written = backupPluginData({ pluginsDir: join(home, 'plugins'), backupsRoot });
  assert.equal(written.length, 1);
  assert.ok(written[0].path.includes(join('backups', 'plugins', 'orbit-discord')));
  assert.ok(existsSync(findLatestPluginDataBackup(backupsRoot, 'orbit-discord')));

  writeFileSync(live, 'newer-live');
  const skipped = restoreLatestPluginData({
    pluginId: 'orbit-discord',
    destDir: pluginsDir,
    backupsRoot,
  });
  assert.equal(skipped, null);
  assert.equal(readFileSync(live, 'utf8'), 'newer-live');

  rmSync(live, { force: true });
  const restored = restoreLatestPluginData({
    pluginId: 'orbit-discord',
    destDir: pluginsDir,
    backupsRoot,
  });
  assert.ok(restored);
  assert.equal(readFileSync(live, 'utf8'), 'first-generation');
  rmSync(home, { recursive: true, force: true });
});

test('disabled reasons are never null', () => {
  assert.match(vaultNotReadyReason({ reason: 'locked' }), /vault was not ready \(locked\)/);
  assert.match(vaultNotReadyReason({}), /unavailable/);
  assert.equal(disabledByFlagReason(), DISABLED_BY_FLAG_REASON);
  assert.match(missingDirectoryReason('orbit-discord'), /orbit-discord/);
});

test.describe('plugin loader boot', { concurrency: false }, () => {
test('vault-not-ready and disabled-by-flag paths store a real reason', async () => {
  const home = tempHome();
  mkdirSync(join(home, 'plugins'), { recursive: true });
  cpSync(join(BUNDLED_PLUGINS, 'orbit-discord'), join(home, 'plugins', 'orbit-discord'), { recursive: true });

  resetPluginLoaderForTests();
  initPluginLoader(host(), {
    orbitHome: home,
    bundledDir: BUNDLED_PLUGINS,
    awaitVaultReady: async () => ({ ok: false, reason: 'master password not primed' }),
    getSecret: () => null,
  });
  await whenPluginsSettled(2000);
  const vaultDisabled = getLoadedPlugins().find((p) => p.id === 'orbit-discord');
  assert.ok(vaultDisabled);
  assert.equal(vaultDisabled.status, 'disabled');
  assert.ok(vaultDisabled.reason);
  assert.match(vaultDisabled.reason, /vault was not ready/);

  resetPluginLoaderForTests();
  initPluginLoader(host(), {
    orbitHome: home,
    bundledDir: BUNDLED_PLUGINS,
    awaitVaultReady: async () => ({ ok: true }),
    getSecret: (key) => (String(key).endsWith('.enabled') ? 'false' : null),
  });
  await whenPluginsSettled(2000);
  const flagDisabled = getLoadedPlugins().find((p) => p.id === 'orbit-discord');
  assert.ok(flagDisabled);
  assert.equal(flagDisabled.status, 'disabled');
  assert.equal(flagDisabled.reason, DISABLED_BY_FLAG_REASON);
  cleanupHome(home);
});

test('delete a seeded plugin directory and re-init restores it and warns by name', { concurrency: false }, async () => {
  const home = tempHome();
  resetPluginLoaderForTests();
  const first = initPluginLoader(host(), {
    orbitHome: home,
    bundledDir: BUNDLED_PLUGINS,
    awaitVaultReady: async () => ({ ok: true }),
    getSecret: () => null,
  });
  await whenPluginsSettled(3000);
  assert.ok(first.seeded.includes('orbit-discord'));
  const pluginDir = join(home, 'plugins', 'orbit-discord');
  assert.ok(existsSync(join(pluginDir, 'index.js')));
  const history = loadPluginHistory(home);
  assert.ok(history.plugins['orbit-discord'], 'successful load must persist history outside plugins/');

  closePluginDb(pluginDir);
  rmSync(pluginDir, { recursive: true, force: true });
  assert.equal(existsSync(pluginDir), false);
  assert.ok(existsSync(join(home, 'plugin-history.json')));

  resetPluginLoaderForTests();
  const second = initPluginLoader(host(), {
    orbitHome: home,
    bundledDir: BUNDLED_PLUGINS,
    awaitVaultReady: async () => ({ ok: true }),
    getSecret: () => null,
  });
  await whenPluginsSettled(3000);
  assert.ok(existsSync(join(pluginDir, 'index.js')), 'first-party plugin must be restored when absent');
  const warning = second.warnings.find((w) => w.id === 'orbit-discord');
  assert.ok(warning, 'loss must be visible by plugin name');
  assert.equal(warning.kind, 'restored');
  assert.match(warning.message, /orbit-discord/);
  assert.match(warning.message, /Discord/);
  const live = getLoadedPlugins().find((p) => p.id === 'orbit-discord');
  assert.equal(live?.restored, true);
  cleanupHome(home);
});

test('previously-active third-party plugin with no seed warns as missing by name', { concurrency: false }, async () => {
  const home = tempHome();
  recordActivePlugin(home, { id: 'acme-notes', name: 'Acme Notes', version: '0.2.0' });
  resetPluginLoaderForTests();
  const result = initPluginLoader(host(), {
    orbitHome: home,
    bundledDir: BUNDLED_PLUGINS,
    awaitVaultReady: async () => ({ ok: true }),
    getSecret: () => null,
  });
  await whenPluginsSettled(3000);
  const missing = result.warnings.find((w) => w.id === 'acme-notes');
  assert.ok(missing);
  assert.equal(missing.kind, 'missing');
  assert.match(missing.message, /acme-notes/);
  assert.match(missing.message, /Acme Notes/);
  const record = getLoadedPlugins().find((p) => p.id === 'acme-notes');
  assert.equal(record.status, 'missing');
  assert.ok(record.reason);
  assert.equal(getPluginWarnings().some((w) => w.id === 'acme-notes'), true);
  cleanupHome(home);
});

test('tools/list settlement waits until vault-gated activation finishes', { concurrency: false }, async () => {
  const home = tempHome();
  mkdirSync(join(home, 'plugins'), { recursive: true });
  cpSync(join(BUNDLED_PLUGINS, 'orbit-discord'), join(home, 'plugins', 'orbit-discord'), { recursive: true });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  resetPluginLoaderForTests();
  initPluginLoader(host(), {
    orbitHome: home,
    bundledDir: join(home, 'empty-bundled'),
    awaitVaultReady: () => gate,
    getSecret: () => null,
  });
  let settled = false;
  const wait = whenPluginsSettled(4000).then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false);
  release({ ok: true });
  await wait;
  assert.equal(settled, true);
  cleanupHome(home);
});

test('bundled discord digest internals match the host contract', { concurrency: false }, () => {
  const home = tempHome();
  const pluginDir = join(home, 'work-plugin');
  cpSync(join(BUNDLED_PLUGINS, 'orbit-discord'), pluginDir, { recursive: true });
  const require = createRequire(import.meta.url);
  const dbMod = require(join(pluginDir, 'db.js'));
  const db = dbMod.initDb();
  db.prepare('INSERT INTO monitored_channels (channel_id, channel_name, guild_name, enabled) VALUES (?, ?, ?, 1)')
    .run('ch-1', 'orbit-updates', 'Test');
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO message_log (message_id, channel_id, author_id, author_name, content, timestamp, flagged, flag_reason, seen) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 0)',
  ).run('m1', 'ch-1', '1', 'Alex', 'orbit shipped', now, 'priority:high|reason:keyword:orbit');
  const plugin = require(join(pluginDir, 'index.js'));
  const digest = plugin._internal.discordDigest({ since_hours: 24 });
  assert.equal(digest.empty, false);
  assert.equal(digest.flagged.length, 1);
  assert.equal(digest.flagged[0].priority, 'high');
  assert.equal(digest.flagged[0].channel_name, 'orbit-updates');
  plugin._internal.markDigestSeen(['m1']);
  const again = plugin._internal.discordDigest({ since_hours: 24 });
  assert.equal(again.empty, true);
  dbMod.closeDb();
  cleanupHome(home);
});
});
