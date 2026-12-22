import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

import { createBoundedDegradedLoopGate } from '../src/startup-resilience.js';

test('chronically degraded loop forces both AGY and Claude polls within the bound', () => {
  let clock = 0;
  const agyGate = createBoundedDegradedLoopGate({ maxDeferMs: 3_000, now: () => clock });
  const claudeGate = createBoundedDegradedLoopGate({ maxDeferMs: 3_000, now: () => clock });
  let agyRuns = 0;
  let claudeRuns = 0;
  const attempt = (gate, run) => {
    const decision = gate.decide({ status: 'degraded', delayMs: 500 });
    if (decision.run) run();
    return decision;
  };

  assert.equal(attempt(agyGate, () => { agyRuns += 1; }).run, false);
  assert.equal(attempt(claudeGate, () => { claudeRuns += 1; }).run, false);
  clock = 2_999;
  assert.equal(attempt(agyGate, () => { agyRuns += 1; }).run, false);
  assert.equal(attempt(claudeGate, () => { claudeRuns += 1; }).run, false);
  clock = 3_000;
  assert.equal(attempt(agyGate, () => { agyRuns += 1; }).forced, true);
  assert.equal(attempt(claudeGate, () => { claudeRuns += 1; }).forced, true);
  assert.equal(agyRuns, 1);
  assert.equal(claudeRuns, 1);
});

test('both production schedulers use the shared bounded gate', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const claude = server.slice(server.indexOf('function startClaudeUsageScheduler()'), server.indexOf('// ── #4032'));
  const agyRefresh = server.slice(server.indexOf('async function refreshAgyQuotaFromLocalUsage()'), server.indexOf('// Deferred scheduler', server.indexOf('async function refreshAgyQuotaFromLocalUsage()')));
  const agyScheduler = server.slice(server.indexOf('function startAgyUsageScheduler()'), server.indexOf('function _parsePowerShellJsonArray'));

  assert.match(claude, /_claudeUsageDegradedGate\.decide\(eventLoop\)/);
  assert.match(claude, /gate\.forced/);
  assert.match(claude, /refreshClaudeQuotaFromCLI\(\{ reason: 'scheduled' \}\)/);
  assert.match(agyScheduler, /_agyUsageDegradedGate\.decide\(eventLoop\)/);
  assert.match(agyScheduler, /gate\.forced/);
  assert.match(agyScheduler, /await refreshAgyQuotaFromLocalUsage\(\)/);
  assert.doesNotMatch(agyRefresh, /eventLoopHealth\.status === 'degraded'/);
});
