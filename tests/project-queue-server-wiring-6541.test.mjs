import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const serverSource = await readFile(path.join(root, 'src', 'server.js'), 'utf8');
const spawnSource = await readFile(path.join(root, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
const schedulerSource = await readFile(path.join(root, 'src', 'project-queue-scheduler.js'), 'utf8');

function sourceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test('#6541 server dispatch delegates launches to project-scoped deadline supervision', () => {
  const body = sourceBetween(
    serverSource,
    'const _runProjectDispatchTick = async',
    '_projectQueueScheduler?.stop?.()',
  );
  assert.match(body, /queueGetManualPauseState\(\)\.paused/);
  assert.match(body, /queueGetProjectPauseState\(slug\)/);
  assert.doesNotMatch(body, /globalParallelCap|getActiveAgentProcessCount\(\)\s*>=/);
  assert.match(body, /countRunningQueueSessions\(slug\) >= maxParallel/);
  assert.match(body, /app\._runIsolationSweep\?\.\('capacity-recheck', slug\)/);
  assert.match(body, /launch\([\s\S]*?spawnClaudeCode\(slug, 'queue-runner'/);
  assert.doesNotMatch(body, /await spawnClaudeCode\(slug, 'queue-runner'/);
  assert.doesNotMatch(serverSource, /for \(const slug of \[\]\)/);
});

test('#6541 launch deadline release is exact-attempt fenced and schedules persisted retry state', () => {
  const body = sourceBetween(
    serverSource,
    'function _releaseProjectLaunchDeadline',
    '// Fix 3 (#2076)',
  );
  assert.match(body, /queueRecordLaunchAttemptFailure\(numericRowId, reason/);
  assert.match(body, /launchAttemptId: row\.launch_attempt_id/);
  assert.match(body, /claimedBy: row\.claimed_by/);
  assert.match(body, /failureStage: 'project_launch_deadline'/);
  assert.match(body, /PROJECT_LAUNCH_RETRY_CONTRACT\.baseBackoffMs/);
  assert.match(body, /claim\.projectLaunchDeadlineExpired/);
  assert.match(body, /_releaseDispatchSlotReservation\(claim\.slotReservationId\)/);
});

test('#6541 worktree provisioning and process registration share the bounded launch contract', () => {
  assert.match(spawnSource, /_runLaunchStage\(\s*'worktree_preparation',\s*_provisionClaimedRunWorktree/);
  assert.match(spawnSource, /_launchStageController\.assertActive\('worktree_preparation'\)/);
  assert.match(spawnSource, /assertLaunchStageActive: \(stage\) => _launchStageController\.assertActive\(stage\)/);
  assert.match(schedulerSource, /covers: Object\.freeze\(\['worktree_provisioning', 'process_registration'\]\)/);
});

test('#6541 isolation sweep ownership is coalesced per project', () => {
  const body = sourceBetween(
    serverSource,
    'const _isoSweepInFlightByProject = new Map()',
    'let _settlementMaintenanceInFlight',
  );
  assert.match(body, /Promise\.allSettled\([\s\S]*?_runIsolationSweep\(label, slug\)/);
  assert.match(body, /_isoSweepInFlightByProject\.get\(requestedSlug\)/);
  assert.match(body, /projectRootsBySlug: \{ \[requestedSlug\]: projectRoots\[requestedSlug\] \}/);
  assert.match(body, /worktreeConfigsBySlug: \{ \[requestedSlug\]: worktreeConfigs\[requestedSlug\] \}/);
});

test('#6541 health exposes every required project diagnostic and authoritative counter', () => {
  const health = sourceBetween(serverSource, 'queue_runner: {', 'bootGate:');
  assert.match(health, /projectLaunchContract:/);
  assert.match(health, /projects: _projectQueueScheduler\?\.diagnostics/);
  for (const field of [
    'currentLaunchPhase',
    'blockedDurationMs',
    'lastSuccessfulPoll',
    'lastFailure',
    'activeLaunchCount',
    'retryBackoffCount',
  ]) {
    assert.match(schedulerSource, new RegExp(`${field}:`));
  }
  for (const state of ['pending', 'retrying', 'launching', 'running']) {
    assert.match(serverSource, new RegExp(`'${state}'`));
  }
});
