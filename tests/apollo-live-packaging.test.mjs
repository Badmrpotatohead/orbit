import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedFirstPartyPlugins, listBundledPluginIds } from '../src/plugins/plugin-seed.js';

const require = createRequire(import.meta.url);
const bundledDir = fileURLToPath(new URL('../defaults/plugins/', import.meta.url));

test('standard first-party seeding installs a self-contained Apollo Live plugin', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'apollo-live-package-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  assert.ok(listBundledPluginIds(bundledDir).includes('orbit-apollo-live'));
  const seeded = seedFirstPartyPlugins({ pluginsDir: temp, bundledDir });
  assert.ok(seeded.includes('orbit-apollo-live'));
  const installed = path.join(temp, 'orbit-apollo-live');
  const entry = require(path.join(installed, 'index.js'));
  assert.equal(typeof entry.activate, 'function');
  assert.ok(Object.values(entry.pluginTools).every(tool => tool.panelOnly));
  const html = await readFile(path.join(installed, 'panel.html'), 'utf8');
  assert.match(html, /panel\.js/);
  for (const file of ['panel.js', 'panel.css', 'replay.json', 'core.js', 'vexa-provider.js',
    'decision-engine.js', 'action-ledger.js', 'model-session.js']) {
    assert.ok((await readFile(path.join(installed, file))).length);
  }
});

test('packaged offline replay reports measured fixture scores without claiming live acceptance', () => {
  const { runReplay } = require('../defaults/plugins/orbit-apollo-live/replay-runner.cjs');
  const result = runReplay();
  assert.equal(result.acceptancePassed, false);
  assert.equal(result.transcriptReplay, true);
  assert.equal(result.synthetic, true);
  assert.ok(result.expectedCommands > 0);
  assert.equal(result.guestExecuted, 0);
  assert.equal('decisions' in result, false);
});
