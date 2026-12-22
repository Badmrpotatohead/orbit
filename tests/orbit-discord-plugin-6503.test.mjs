import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  initPluginLoader,
  resetPluginLoaderForTests,
  getLoadedPlugins,
  whenPluginsSettled,
} from '../src/plugins/plugin-loader.js';
import { seedFirstPartyPlugins, refreshFirstPartyPlugins } from '../src/plugins/plugin-seed.js';
import { resolveOrbitHostRoot } from '../src/plugins/plugin-host-root.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLED = join(REPO_ROOT, 'defaults', 'plugins', 'orbit-discord');
const REQUIRED_TOOLS = [
  'discord_read',
  'discord_channels',
  'discord_digest',
  'discord_monitor_add',
];
const REQUIRED_MANIFEST_FIELDS = ['id', 'name', 'version', 'entry', 'permissions', 'config'];

const loaderRequire = createRequire(join(REPO_ROOT, 'src/plugins/plugin-loader.js'));

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'orbit-discord-6503-'));
}

function fakeApp() {
  return { get() {}, post() {}, delete() {}, use() {} };
}

function closePluginDb(pluginDir) {
  const dbPath = join(pluginDir, 'db.js');
  if (!existsSync(dbPath)) return;
  try { loaderRequire(dbPath).closeDb(); } catch { /* not opened */ }
  try { delete loaderRequire.cache[loaderRequire.resolve(dbPath)]; } catch { /* ignore */ }
  try { delete loaderRequire.cache[loaderRequire.resolve(join(pluginDir, 'index.js'))]; } catch { /* ignore */ }
}

function cleanupHome(home) {
  closePluginDb(join(home, 'plugins', 'orbit-discord'));
  resetPluginLoaderForTests();
  try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows may keep a temp lock */ }
}

test('bundled orbit-discord uses manifest.json, not orbit-plugin.json', () => {
  assert.equal(existsSync(join(BUNDLED, 'manifest.json')), true);
  assert.equal(existsSync(join(BUNDLED, 'orbit-plugin.json')), false);
  const manifest = JSON.parse(readFileSync(join(BUNDLED, 'manifest.json'), 'utf8'));
  for (const field of REQUIRED_MANIFEST_FIELDS) {
    assert.notEqual(manifest[field], undefined, `manifest missing ${field}`);
  }
  assert.equal(manifest.id, 'orbit-discord');
  assert.equal(manifest.entry, 'index.js');
  assert.ok(Array.isArray(manifest.permissions));
  assert.ok(Array.isArray(manifest.config));
  for (const name of REQUIRED_TOOLS) {
    assert.ok(manifest.mcp.tools.includes(name), `manifest mcp.tools missing ${name}`);
  }
});

test('package.json ships defaults/plugins via files and extraResources', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('defaults/plugins/'));
  const extras = pkg.build.extraResources.map((entry) => entry.from);
  assert.ok(extras.includes('defaults'));
  assert.ok(extras.includes('defaults/plugins'));
});

test('pluginTools exports the four Discord MCP tools with registerable schemas', () => {
  assert.equal(
    JSON.parse(readFileSync(join(BUNDLED, 'package.json'), 'utf8')).type,
    'commonjs',
    'bundled plugin must declare commonjs so it can load inside the ESM repo',
  );
  const plugin = loaderRequire(join(BUNDLED, 'index.js'));
  assert.equal(typeof plugin, 'function');
  assert.equal(typeof plugin.pluginTools, 'object');
  for (const name of REQUIRED_TOOLS) {
    const def = plugin.pluginTools[name];
    assert.ok(def, `missing pluginTools.${name}`);
    assert.equal(def.name, name);
    assert.equal(typeof def.handler, 'function');
    assert.equal(def.inputSchema?.type, 'object');
  }
});

test('initDb creates an empty schema and does not fabricate rows', () => {
  const home = tempHome();
  const pluginsDir = join(home, 'plugins');
  seedFirstPartyPlugins({ pluginsDir, bundledDir: join(REPO_ROOT, 'defaults', 'plugins') });
  const pluginDir = join(pluginsDir, 'orbit-discord');
  assert.equal(existsSync(join(pluginDir, 'data.db')), false, 'seed must not copy data.db');

  const dbMod = loaderRequire(join(pluginDir, 'db.js'));
  const db = dbMod.initDb();
  const channels = db.prepare('SELECT COUNT(*) AS c FROM monitored_channels').get().c;
  const rules = db.prepare('SELECT COUNT(*) AS c FROM watch_rules').get().c;
  const messages = db.prepare('SELECT COUNT(*) AS c FROM message_log').get().c;
  assert.equal(Number(channels), 0);
  assert.equal(Number(rules), 0);
  assert.equal(Number(messages), 0);
  assert.equal(existsSync(join(pluginDir, 'data.db')), true);
  dbMod.closeDb();
  cleanupHome(home);
});

test('loader registers the four tools through the MCP bridge', async () => {
  const home = tempHome();
  const registered = [];
  resetPluginLoaderForTests();
  initPluginLoader({
    app: fakeApp(),
    config: { projects: {} },
    broadcastEvent() {},
    registerPluginTool(toolDef) {
      registered.push(toolDef.name);
    },
  }, {
    orbitHome: home,
    bundledDir: join(REPO_ROOT, 'defaults', 'plugins'),
    awaitVaultReady: async () => ({ ok: true }),
    getSecret: () => null,
  });
  await whenPluginsSettled(3000);
  const live = getLoadedPlugins().find((p) => p.id === 'orbit-discord');
  assert.ok(live, 'orbit-discord must load');
  assert.equal(live.status, 'loaded');
  assert.equal(live.reason, null);
  for (const name of REQUIRED_TOOLS) {
    assert.ok(registered.includes(name), `registerPluginTool was not called for ${name}: ${registered.join(',')}`);
  }
  cleanupHome(home);
});

test('tools are skipped with a log when the MCP bridge is missing', async () => {
  const home = tempHome();
  resetPluginLoaderForTests();
  initPluginLoader({
    app: fakeApp(),
    config: { projects: {} },
    broadcastEvent() {},
  }, {
    orbitHome: home,
    bundledDir: join(REPO_ROOT, 'defaults', 'plugins'),
    awaitVaultReady: async () => ({ ok: true }),
    getSecret: () => null,
  });
  await whenPluginsSettled(3000);
  const live = getLoadedPlugins().find((p) => p.id === 'orbit-discord');
  assert.ok(live);
  assert.equal(live.status, 'loaded');
  cleanupHome(home);
});

// ── #6503 runtime + upgrade regressions ─────────────────────────────────────
// The plugin used to require('node:sqlite'), which does not exist in the Node
// 20 that Electron 33 embeds, so it was disabled in every shipped build while
// looking healthy under the machine's standalone Node.

test('db.js does not depend on node:sqlite existing', () => {
  const source = readFileSync(join(BUNDLED, 'db.js'), 'utf8');
  assert.ok(
    source.includes('better-sqlite3'),
    'db.js must be able to open the store without node:sqlite',
  );

  const hostRoot = resolveOrbitHostRoot();
  assert.equal(existsSync(join(hostRoot, 'node_modules')), true, `host root has no node_modules: ${hostRoot}`);

  const driver = loaderRequire(join(BUNDLED, 'db.js')).resolveSqliteDriver();
  assert.ok(['better-sqlite3', 'node:sqlite'].includes(driver.name), `unexpected driver ${driver.name}`);
  if (process.versions.electron) {
    // Electron 33 has no node:sqlite at all, so the only correct answer here is
    // the host's native build. Seeing node:sqlite would mean the probe lied.
    assert.equal(driver.name, 'better-sqlite3');
  }
  const probe = driver.open(':memory:');
  probe.exec('CREATE TABLE t (a INTEGER)');
  probe.prepare('INSERT INTO t (a) VALUES (?)').run(1);
  assert.equal(Number(probe.prepare('SELECT COUNT(*) AS c FROM t').get().c), 1);
  probe.close();
});

test('a stale install is refreshed to the bundled version without losing data', () => {
  const home = tempHome();
  const pluginsDir = join(home, 'plugins');
  const bundledDir = join(REPO_ROOT, 'defaults', 'plugins');
  seedFirstPartyPlugins({ pluginsDir, bundledDir });
  const dest = join(pluginsDir, 'orbit-discord');

  // Recreate what an install made by an older build looks like: an older
  // manifest version and the broken node:sqlite-only db.js beside live data.
  const manifest = JSON.parse(readFileSync(join(dest, 'manifest.json'), 'utf8'));
  const bundledVersion = manifest.version;
  writeFileSync(join(dest, 'manifest.json'), JSON.stringify({ ...manifest, version: '0.0.1' }, null, 2));
  writeFileSync(join(dest, 'db.js'), "const { DatabaseSync } = require('node:sqlite');");
  writeFileSync(join(dest, 'data.db'), 'live-user-data');
  writeFileSync(join(dest, 'USER-MARKER'), 'keep-me');

  const refreshed = refreshFirstPartyPlugins({ pluginsDir, bundledDir });
  assert.deepEqual(refreshed, [{ id: 'orbit-discord', from: '0.0.1', to: bundledVersion }]);
  assert.equal(
    readFileSync(join(dest, 'db.js'), 'utf8'),
    readFileSync(join(bundledDir, 'orbit-discord', 'db.js'), 'utf8'),
    'refresh must replace the stale plugin code',
  );
  assert.equal(JSON.parse(readFileSync(join(dest, 'manifest.json'), 'utf8')).version, bundledVersion);
  assert.equal(readFileSync(join(dest, 'data.db'), 'utf8'), 'live-user-data', 'refresh must not touch plugin data');
  assert.equal(readFileSync(join(dest, 'USER-MARKER'), 'utf8'), 'keep-me', 'refresh must not remove user files');

  // Steady state: a matching version rewrites nothing.
  assert.deepEqual(refreshFirstPartyPlugins({ pluginsDir, bundledDir }), []);
  cleanupHome(home);
});
