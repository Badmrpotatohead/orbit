import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildQueuePauseStatus } from '../src/server.js';

const root = process.cwd();
const dashboard = readFileSync(join(root, 'src/dashboard.html'), 'utf8');
const server = readFileSync(join(root, 'src/server.js'), 'utf8');

test('#6558 queue tab reads project pause state live rather than a status snapshot', () => {
  assert.match(dashboard, /safeFetch\(`\/api\/queue\/pause\?project=\$\{encodeURIComponent\(slug\)\}`/);
  assert.match(dashboard, /no stale snapshot fallback/);
  assert.match(dashboard, /_pdQueuePauseBannerHtml\(slug, winId, pauseContext\)/);
});

test('#6558 paused rows and approve feedback identify pause holds', () => {
  assert.match(dashboard, /Held by pause/);
  assert.match(dashboard, /Approved, but held by pause until you resume the queue/);
  assert.match(dashboard, /pdQueueResumePausedQueue/);
});

test('#6558 global pause state exposes operator attribution and all live project pauses', () => {
  const pause = buildQueuePauseStatus({
    pauseState: { paused: true, updatedBy: 'operator:operator;surface:pipeline-header', updatedAt: 'durable-time' },
    projectPauses: [{ project: 'canary-a', paused: true }],
  });
  assert.deepEqual(pause.attribution, { actor: 'operator', surface: 'pipeline-header', timestamp: 'durable-time' });
  assert.deepEqual(pause.projectPauses, [{ project: 'canary-a', paused: true }]);
  assert.match(server, /\[queue-pause-audit\] action=/);
  assert.match(dashboard, /actor: 'operator', surface: 'pipeline-header'/);
});
