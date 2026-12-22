import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  buildCapacityPauseReason,
  isCapacityPauseReason,
} from '../src/worktree-run-isolation.js';

const serverSource = readFileSync(join(resolve('.'), 'src', 'server.js'), 'utf8');
const dashboardSource = readFileSync(join(resolve('.'), 'src', 'dashboard.html'), 'utf8');

test('worktree-capacity pauses contain a dashboard-readable explanation', () => {
  const reason = buildCapacityPauseReason({
    slug: 'orbit',
    capCount: 3,
    maxWorktrees: 3,
  });

  assert.equal(isCapacityPauseReason(reason), true);
  assert.match(reason.headline, /3 run-worktree slots/);
  assert.match(reason.detail, /resume.*automatically/i);
});

test('worktree capacity is backpressure and never becomes a durable queue pause', () => {
  assert.match(
    serverSource,
    /const capacityWait = _isoIsCapacityPauseReason\(reason\);[\s\S]*?const effectiveReason = capacityWait \? null : reason;/,
  );
  assert.match(
    serverSource,
    /source: capacityWait \? 'capacity-wait' : 'system-recovery'/,
  );
  assert.match(
    serverSource,
    /_isoIsCapacityPauseReason\(state\?\.systemReason\)[\s\S]*?source: 'capacity-wait-migration'/,
  );
});

test('desktop UI suppresses legacy worktree-capacity pause banners and notifications', () => {
  assert.match(
    dashboardSource,
    /function _isWorktreeCapacityWait\(reason\)/,
  );
  assert.match(
    dashboardSource,
    /queuePausedReason: _isWorktreeCapacityWait\(s\.queuePausedReason\) \? null : s\.queuePausedReason/,
  );
  assert.match(
    dashboardSource,
    /window\.rpQueuePausedState = j\.paused === true && !capacityWait;/,
  );
  assert.match(
    dashboardSource,
    /recordQueuePause\(details = \{\}\) \{\s+if \(_isWorktreeCapacityWait\(details\)/,
  );
});

test('queue polling sweeps and rechecks recoverable capacity pauses', () => {
  assert.match(
    serverSource,
    /if \(_isoIsCapacityPauseReason\(projectPauseReason\)\) \{[\s\S]*?app\._runIsolationSweep\?\.\('capacity-recheck', slug\)/,
  );
  assert.match(
    serverSource,
    /&& !_isoIsCapacityPauseReason\(projectPauseReason\)\s+\) \{\s+log\(`\[queue-runner\]/,
  );
});

test('clean merge scans do not erase the capacity pause before the capacity gate rechecks it', () => {
  assert.match(
    serverSource,
    /&& !isStaleStashPauseReason\(currentPauseReason\)\s+&& !_isoIsCapacityPauseReason\(currentPauseReason\)/,
  );
});
