import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildQueuePauseStatus } from '../src/server.js';

const root = process.cwd();
const mobilePipelineSource = readFileSync(join(root, 'orbit-mobile/src/components/Pipeline.tsx'), 'utf8');
const serverSource = readFileSync(join(root, 'src/server.js'), 'utf8');

test('#6234 an unscoped pause read keeps a single system-paused project out of the global control', () => {
  const state = buildQueuePauseStatus({
    pauseState: { paused: false },
    blockedProjects: [{
      project: 'blc',
      reason: { reason: 'stale_stash' },
      running: 2,
      held: 3,
    }],
    running: 9,
    held: 11,
  });

  assert.equal(state.paused, false);
  assert.deepEqual(state.blockedProjects, [{
    project: 'blc',
    reason: { reason: 'stale_stash' },
    running: 2,
    held: 3,
  }]);
  assert.equal(state.running, 9, 'global counts remain global only when the global pause is shown');
});

test('#6234 a global manual pause is the only unscoped pause state', () => {
  const state = buildQueuePauseStatus({ pauseState: { paused: true, updatedBy: 'pause-api' } });
  assert.equal(state.paused, true);
  assert.deepEqual(state.blockedProjects, []);
});

test('#6234 restored is startup provenance, not a mirror of paused', () => {
  const createdThisSession = buildQueuePauseStatus({
    pauseState: { paused: true },
    manualPauseRestoredAtStartup: false,
  });
  const restoredAtStartup = buildQueuePauseStatus({
    pauseState: { paused: true },
    manualPauseRestoredAtStartup: true,
  });

  assert.equal(createdThisSession.restored, false);
  assert.equal(restoredAtStartup.restored, true);
});

test('#6234 mobile renders system pauses as project notices with project-scoped resume', () => {
  assert.match(mobilePipelineSource, /queuePauseStatus\?\.paused && \(/, 'the global banner remains gated by global paused only');
  assert.match(mobilePipelineSource, /data-orbit-project-system-pause=\{blocked\.project\}/);
  assert.match(mobilePipelineSource, /\{blocked\.running\} running will finish, \{blocked\.held\} held/);
  assert.match(mobilePipelineSource, /api\.setQueuePaused\(false, project\)/);
  assert.match(serverSource, /requestedProject\s*\?\s*queueGetProjectPauseState\(requestedProject\)\s*:\s*queueSetManualPauseState/);
});
