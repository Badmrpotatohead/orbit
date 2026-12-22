import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import { initPluginLoader, resetPluginLoaderForTests, whenPluginsSettled, pluginToolOriginAllowed } from '../src/plugins/plugin-loader.js';

test('plugin call-tool rejects cross-origin browser requests while keeping same-origin and native clients', async t => {
  const home = mkdtempSync(join(tmpdir(), 'plugin-csrf-'));
  const bundled = join(home, 'bundled');
  const plugin = join(home, 'plugins', 'csrf-test');
  mkdirSync(bundled, { recursive: true });
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, 'manifest.json'), JSON.stringify({
    id: 'csrf-test', name: 'CSRF test', version: '1.0.0', entry: 'index.js', permissions: [], config: [],
    panel: { page: 'panel.html' },
  }));
  writeFileSync(join(plugin, 'index.js'), "module.exports = { pluginTools: { sample: { panelOnly: true, handler: async () => ({ called: true }) } } };\n");
  writeFileSync(join(plugin, 'panel.html'), '<!doctype html><title>Test</title>');
  const app = express();
  resetPluginLoaderForTests();
  initPluginLoader({ app, config: { projects: {} }, broadcastEvent() {},
    requireLocalhost: (_req, _res, next) => next(), registerPluginTool() {} },
  { orbitHome: home, bundledDir: bundled, awaitVaultReady: async () => ({ ok: true }), getSecret: () => null });
  await whenPluginsSettled(3000);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    resetPluginLoaderForTests();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = `${origin}/api/plugins/csrf-test/call-tool`;
  async function post(headers = {}) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ tool: 'sample', args: {} }) });
    return { status: response.status, body: await response.json() };
  }
  assert.equal((await post({ Origin: 'https://foreign.example' })).status, 403);
  assert.equal((await post({ Origin: 'null' })).status, 403);
  assert.equal((await post({ Origin: 'file:///panel.html' })).status, 403);
  assert.equal((await post({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.deepEqual((await post({ Origin: origin })).body, { ok: true, result: { called: true } });
  assert.deepEqual((await post()).body, { ok: true, result: { called: true } });
  assert.deepEqual((await post({ Authorization: 'Bearer fixture-native-token' })).body,
    { ok: true, result: { called: true } });
  assert.equal(pluginToolOriginAllowed({ headers: { host: 'remote.example', authorization: 'Bearer token' }, tokenEntry: { scope: 'full' } }), true);
});
