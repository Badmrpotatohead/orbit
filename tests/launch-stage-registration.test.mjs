import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  LaunchStageContractError,
  PRE_REGISTRATION_STAGES,
  PRE_REGISTRATION_STAGE_TIMEOUT_MS,
  createLaunchStageDeadlineController,
} from '../src/launch-stage-deadline.js';

const SPAWN_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'spawn', 'spawn-claude-code.js');

function stagesEnteredBySpawnPath() {
  const source = readFileSync(SPAWN_PATH, 'utf8');
  const names = new Set();
  for (const match of source.matchAll(/_(?:run|enter)LaunchStage\(\s*'([a-z_]+)'/g)) names.add(match[1]);
  return [...names].sort();
}

// #7001 added `codex_hook_trust` to the Codex spawn path but not to the stage
// list. The controller rejected it on entry, the spawn path read that rejection
// as a failed trust check, and every Codex run silently lost its PTY. Nothing
// failed, so nothing surfaced. Pin the two halves together.
test('every launch stage the spawn path enters is registered', () => {
  const entered = stagesEnteredBySpawnPath();
  assert.ok(entered.length > 0, 'expected to find launch stage entries in the spawn path');
  const unregistered = entered.filter(stage => !PRE_REGISTRATION_STAGES.includes(stage));
  assert.deepEqual(unregistered, [], `unregistered launch stages: ${unregistered.join(', ')}`);
});

test('every registered launch stage has a timeout budget', () => {
  const missing = PRE_REGISTRATION_STAGES.filter(stage => !Number.isFinite(PRE_REGISTRATION_STAGE_TIMEOUT_MS[stage]));
  assert.deepEqual(missing, [], `stages without a budget: ${missing.join(', ')}`);
});

test('an unregistered stage raises the contract error, not a bare TypeError', async () => {
  const controller = createLaunchStageDeadlineController({
    rowId: 7001,
    launchAttemptId: 'contract-error',
    persistStage: () => ({ changed: true }),
  });
  await assert.rejects(
    () => controller.run('not_a_real_stage', () => 'unreachable'),
    error => {
      assert.ok(error instanceof LaunchStageContractError);
      assert.ok(error instanceof TypeError, 'must stay assignable to existing TypeError handling');
      assert.equal(error.code, 'LAUNCH_STAGE_UNREGISTERED');
      assert.equal(error.stage, 'not_a_real_stage');
      assert.equal(error.retryable, false);
      return true;
    },
  );
});
