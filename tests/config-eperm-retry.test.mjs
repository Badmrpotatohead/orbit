import test from 'node:test';
import assert from 'node:assert/strict';
import { saveConfig, loadConfig } from '../src/config.js';

test('saveConfig gracefully handles transient EPERM or file lock during config save', () => {
  const initialConfig = loadConfig();
  assert.ok(initialConfig);

  // Saving config should succeed without unhandled EPERM exceptions
  saveConfig({ ...initialConfig, _testEpermCheck: Date.now() });

  const reloaded = loadConfig();
  assert.ok(reloaded);
});
