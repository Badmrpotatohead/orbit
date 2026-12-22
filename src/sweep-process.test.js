import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSweepChildEnv } from './sweep-process.js';

test('buildSweepChildEnv sets Electron run-as-node for the Sweep child', () => {
  const env = buildSweepChildEnv('C:\\Sivants Projects\\Orbit\\sweep');

  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(env.ORBIT_SWEEP_CHILD, '1');
});

test('buildSweepChildEnv threads PLAYWRIGHT_BROWSERS_PATH into the capture child when provided (#4707)', () => {
  const withBrowsers = buildSweepChildEnv('C:\\sweep-tools', 7357, { browsersPath: 'C:\\sweep-tools\\ms-playwright' });
  assert.equal(withBrowsers.PLAYWRIGHT_BROWSERS_PATH, 'C:\\sweep-tools\\ms-playwright');

  // Omitted for the viewer sidecar — no browser needed, so we do not force the var.
  const noBrowsers = buildSweepChildEnv('C:\\sweep-tools', 7357);
  assert.equal(noBrowsers.PLAYWRIGHT_BROWSERS_PATH, undefined);
});
