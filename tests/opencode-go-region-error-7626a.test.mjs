// Prompt #7626a — a Go model's RegionError (measured 2026-09-18: DeepSeek models
// on Go 403 "only available hosted in China and requires explicit opt-in" until
// the workspace opts in) must map to an explicit, actionable message rather than
// a generic launch failure.

import test from 'node:test';
import assert from 'node:assert/strict';

import { detectOpenCodeGoRegionError, OPENCODE_GO_REGION_ERROR_MESSAGE } from '../src/opencode-go-region-error.js';

test('detectOpenCodeGoRegionError matches the measured RegionError signature', () => {
  const body = JSON.stringify({ error: { name: 'RegionError', message: 'only available hosted in China and requires explicit opt in' } });
  assert.ok(detectOpenCodeGoRegionError(body, ''));
  assert.ok(detectOpenCodeGoRegionError('', body));
});

test('detectOpenCodeGoRegionError matches the plain-text phrase even without the error name', () => {
  assert.ok(detectOpenCodeGoRegionError('This model is only available hosted in China and requires explicit opt-in.', ''));
});

test('detectOpenCodeGoRegionError returns null for ordinary output and other failures', () => {
  assert.equal(detectOpenCodeGoRegionError('opencode: session complete', ''), null);
  assert.equal(detectOpenCodeGoRegionError('', 'Error: rate limit exceeded'), null);
  assert.equal(detectOpenCodeGoRegionError('', ''), null);
});

test('the mapped message names the region opt-in setting and the console URL', () => {
  assert.match(OPENCODE_GO_REGION_ERROR_MESSAGE, /region opt-in/i);
  assert.match(OPENCODE_GO_REGION_ERROR_MESSAGE, /https:\/\/opencode\.ai\/auth/);
  assert.doesNotMatch(OPENCODE_GO_REGION_ERROR_MESSAGE, /exited with code/i, 'must not read like the generic failure message');
});
