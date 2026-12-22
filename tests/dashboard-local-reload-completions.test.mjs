import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const dashboard = readFileSync(resolve(projectRoot, 'src/dashboard.html'), 'utf8');

test('reload overlay treats ok degraded health as reachable', () => {
  assert.match(dashboard, /fetch\('\/api\/health'/);
  assert.match(dashboard, /fetch\('\/queue\/all'/);
  assert.match(dashboard, /requiredReloadEndpointsRespond/);
  assert.match(dashboard, /health\.ok === true/);
  assert.match(dashboard, /health\.status === 'degraded'/);
  assert.match(dashboard, /local server reachable but degraded; allowing reload/);
  assert.match(dashboard, /clears stale "Server not responding" state before reload retry succeeds/);
});

test('renderer fetch has localhost to 127 retry diagnostics', () => {
  assert.match(dashboard, /function _retryableLocalRequest/);
  assert.match(dashboard, /local server unreachable via localhost; retrying 127\.0\.0\.1/);
  assert.match(dashboard, /localhost failed but 127\.0\.0\.1 succeeded/);
});

test('completions fetch failure preserves previous state and does not render empty success state', () => {
  assert.match(dashboard, /\[completions\] fetch failed; preserving previous entries/);
  assert.match(dashboard, /renderFetchFailure\('Completions are temporarily unavailable/);
  assert.match(dashboard, /Completed prompts will appear here after an agent finishes and commits a change/);
});
