import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SPAWN_SOURCE = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
const SERVER_SOURCE = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('harness deferral copy describes its bounded retry lifecycle', () => {
  assert.doesNotMatch(SPAWN_SOURCE, /this row stays queued and retries automatically/);
  const truthfulCopy = 'Orbit retries this row automatically while attempts remain; after the retry limit, it pauses for manual retry.';
  assert.equal(SPAWN_SOURCE.split(truthfulCopy).length - 1, 2);
});

test('completion-log bookkeeping cannot replace the row primary error', () => {
  const start = SERVER_SOURCE.indexOf('// Final failure — log loudly and preserve DB status.');
  const end = SERVER_SOURCE.indexOf('// Kick off an immediate observe-only accounting pass', start);
  assert.ok(start >= 0 && end > start, 'completion-log final-failure branch must remain locatable');
  const branch = SERVER_SOURCE.slice(start, end);
  assert.match(branch, /completionLogFailureMessage/);
  assert.match(branch, /UPDATE prompts\s+SET stderr = CASE/);
  assert.doesNotMatch(branch, /SET error\s*=/);
  assert.doesNotMatch(branch, /operator reconciliation required/);
});
