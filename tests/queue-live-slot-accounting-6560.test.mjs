import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { activeDispatchSessions } from '../src/queue-live-slot-accounting.js';

const root = path.resolve(import.meta.dirname, '..');
const serverSource = await readFile(path.join(root, 'src', 'server.js'), 'utf8');

test('#6560 two active sessions plus a just-settled registration leave the third project slot available', () => {
  const sessions = new Map([
    ['orbit--q10840', {
      slug: 'orbit', queueRowId: 10840, source: 'queue', pid: 1040, exitCode: null,
    }],
    ['orbit--q10841', {
      slug: 'orbit', queueRowId: 10841, source: 'queue', pid: 1041, exitCode: null,
    }],
    ['orbit--q10839', {
      slug: 'orbit', queueRowId: 10839, source: 'queue', pid: 1039, exitCode: 0,
    }],
  ]);

  const counted = activeDispatchSessions(sessions, { slug: 'orbit' });

  assert.equal(counted.length, 2);
  assert.equal(counted.length < 3, true, 'the project-capacity gate must permit the third claim');
  assert.deepEqual(counted.map(({ sessionId }) => sessionId), ['orbit--q10840', 'orbit--q10841']);
});

test('#6560 the exit finalizer releases capacity and every scheduler decline identifies its counted sessions', () => {
  const dispatchStart = serverSource.indexOf('const _runProjectDispatchTick = async');
  const dispatchEnd = serverSource.indexOf('_projectQueueScheduler?.stop?.()', dispatchStart);
  const dispatchBody = serverSource.slice(dispatchStart, dispatchEnd);

  assert.match(serverSource, /_exitEntry\.exitCode = code \?\?/);
  assert.doesNotMatch(serverSource, /_dispatchSlotReleased/);
  assert.match(dispatchBody, /dispatch declined reason=\$\{reason\} counted=\$\{counted\.length\} max_parallel=\$\{maxParallel\} sessions=/);
  assert.match(dispatchBody, /return _declineDispatch\('project_capacity'\)/);
  assert.equal(
    (dispatchBody.match(/return \{ skipped:/g) || []).length,
    1,
    'the decline helper must be the only path that returns a scheduler skip',
  );
});
