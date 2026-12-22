import test from 'node:test';
import { assertSourceContains } from './helpers/assert-source-contains.mjs';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboard = readFileSync(resolve(__dirname, '../src/dashboard.html'), 'utf8');

test('Daily Summary modal uses an honest busy state while backing off', () => {
  assertSourceContains(dashboard, /const _dsBusyBackoffDelaysMs = \[5000, 15000, 25000, 30000\]/);
  assertSourceContains(dashboard, /Project summaries are temporarily unavailable\. Orbit will retry automatically\./);
  assertSourceContains(dashboard, /onclick="_dsRetryNow\(\)"/);
  assertSourceContains(dashboard, /_dsScheduleBusyRetry\(win, token\);/);
  assertSourceContains(dashboard, /if \(r\.status === 503\)/);
});
