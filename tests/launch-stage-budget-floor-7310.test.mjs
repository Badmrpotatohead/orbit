// #7310 — launch stage budgets must not be smaller than the stage costs on
// this machine. Measured 2026-09-08 (orbit + cadenze projects): prompt_preparation
// timed out 67 times against a 5,000ms budget (avg elapsed 5.7s, event-loop hold
// 1.7s); process_registration timed out 18 times against a 5,000ms budget (avg
// elapsed 8.2s, hold 6.1s). Commit 0849ed0ff (#7287) set those 5,000ms values and
// deleted the attempt/load widening that used to cover the gap. This test pins
// the corrected floors so a future edit cannot silently shrink them back down,
// and asserts that history calibration (#7310 also removed) cannot widen or
// otherwise change a resolved budget.

import assert from 'node:assert/strict';
import test from 'node:test';
import { PRE_REGISTRATION_STAGE_TIMEOUT_MS } from '../src/launch-stage-deadline.js';
import { resolveLaunchStageHistoryBudget } from '../src/launch-stage-history.js';

test('prompt_preparation and process_registration budgets clear their measured 2026-09-08 costs', () => {
  assert.ok(
    PRE_REGISTRATION_STAGE_TIMEOUT_MS.prompt_preparation >= 30_000,
    `prompt_preparation must be >= 30_000ms, got ${PRE_REGISTRATION_STAGE_TIMEOUT_MS.prompt_preparation}`,
  );
  assert.ok(
    PRE_REGISTRATION_STAGE_TIMEOUT_MS.process_registration >= 20_000,
    `process_registration must be >= 20_000ms, got ${PRE_REGISTRATION_STAGE_TIMEOUT_MS.process_registration}`,
  );
});

test('resolveLaunchStageHistoryBudget returns exactly the base budget with no calibration fields', () => {
  // #7310 removed the calibration read entirely, so this no longer touches the
  // database at all -- a null "db" proves it, without pulling in better-sqlite3.
  const db = null;
  const input = {
    nodeId: 'node-7310',
    projectId: 'orbit',
    projectRoot: 'C:/Sivants Projects/Orbit',
    filesystemClass: 'project-root',
    stage: 'prompt_preparation',
    baseMs: 30_000,
    hardCapMs: 180_000,
    loadFactor: 3,
  };
  const result = resolveLaunchStageHistoryBudget(db, input);
  assert.deepEqual(result, { timeoutMs: 30_000, source: 'fixed-base' });
  assert.equal('percentileMs' in result, false);
  assert.equal('trusted' in result, false);
  assert.equal('sampleCount' in result, false);
  assert.equal('retentionMs' in result, false);
  assert.equal('maxSamples' in result, false);
  assert.equal('minimumSamples' in result, false);
});
