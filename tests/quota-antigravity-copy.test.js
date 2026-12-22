import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboard = readFileSync(resolve(__dirname, '../src/dashboard.html'), 'utf8');

test('Antigravity quota setup card uses the CLI refresh flow and new copy', () => {
  assert.match(dashboard, /title: 'Antigravity'/);
  assert.match(dashboard, /state: 'no snapshot'/);
  assert.match(dashboard, /copy: 'Refresh reads the local Antigravity CLI usage panel and stores the latest model limits\.'/);
  assert.match(dashboard, /button: 'Refresh'/);
  assert.match(dashboard, /foot: 'Uses the installed Antigravity CLI'/);
  assert.match(dashboard, /onclick: 'dtQuotaRetryAgy\(\)'/);

  assert.doesNotMatch(dashboard, /Connect Antigravity/);
  assert.doesNotMatch(dashboard, /Open Antigravity to sign in/);
  assert.doesNotMatch(dashboard, /Open Antigravity'/);
  assert.doesNotMatch(dashboard, /No Orbit-owned connect flow/);
  assert.doesNotMatch(dashboard, /quotaCopyText\('agy'\)/);
});

test('Antigravity quota drawer copy no longer tells users to open the desktop app', () => {
  assert.doesNotMatch(dashboard, /Make sure an Antigravity CLI session is running/);
  assert.doesNotMatch(dashboard, /Antigravity not running — open it to load quota/);
  assert.doesNotMatch(dashboard, /Token expired — reopen Antigravity to refresh credentials/);
  assert.match(dashboard, /Refresh reads the local Antigravity CLI usage panel/);
});
