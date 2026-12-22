import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  reconcileStaleStashPauseWithLiveGit,
  setQueuePauseState,
  _queuePausedReasons,
} from '../src/server.js';

const SLUG = 'stash-sync-test';
const ROOT = 'C:\\Repos\\stash-sync-test';
const OLD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NEW_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function staleReason(overrides = {}) {
  return {
    project: SLUG,
    reason: 'stale_stash',
    stashSha: OLD_SHA,
    stashMessage: '[orbit-autostash queue=1 prompt=1 origin=pre-pull]',
    detectedAt: '2026-05-28T00:00:00.000Z',
    ...overrides,
  };
}

function listResult(stdout, status = 0, stderr = '') {
  return async () => ({ status, stdout, stderr });
}

test.afterEach(() => {
  _queuePausedReasons.delete(SLUG);
});

test('stale stash check-again clears the pause when live git stash list is empty', async () => {
  const events = [];
  _queuePausedReasons.set(SLUG, staleReason());

  const result = await reconcileStaleStashPauseWithLiveGit({
    slug: SLUG,
    projectRoot: ROOT,
    reason: _queuePausedReasons.get(SLUG),
    runGitList: listResult(''),
    setPauseState: setQueuePauseState,
    emit: event => events.push(event),
    logFn: () => {},
  });

  assert.equal(result.action, 'cleared_missing');
  assert.equal(_queuePausedReasons.has(SLUG), false);
  assert.deepEqual(events.map(event => event.type), ['queue-unpaused', 'queue-updated']);

  const nextTick = await reconcileStaleStashPauseWithLiveGit({
    slug: SLUG,
    projectRoot: ROOT,
    reason: _queuePausedReasons.get(SLUG),
    runGitList: () => {
      throw new Error('watchdog should not invoke git when no stale-stash pause is active');
    },
    setPauseState: setQueuePauseState,
    emit: event => events.push(event),
    logFn: () => {},
  });

  assert.equal(nextTick.action, 'not_stale_stash');
});

test('stale stash sync records a newly-created live stash without retaining a queue pause', async () => {
  const events = [];
  _queuePausedReasons.set(SLUG, staleReason());

  const result = await reconcileStaleStashPauseWithLiveGit({
    slug: SLUG,
    projectRoot: ROOT,
    reason: _queuePausedReasons.get(SLUG),
    runGitList: listResult(`${NEW_SHA}\x1fstash@{0}\x1fmanual save during cleanup\n`),
    setPauseState: setQueuePauseState,
    emit: event => events.push(event),
    logFn: () => {},
  });

  assert.equal(result.action, 'replaced_with_live_stash');
  assert.equal(result.reason.stashSha, NEW_SHA);
  assert.equal(result.reason.reconciledFromStashSha, OLD_SHA);
  assert.equal(_queuePausedReasons.has(SLUG), false);
  assert.deepEqual(events.map(event => event.type), ['queue-unpaused', 'queue-updated']);
});

test('stale stash sync clears the pause when stash diagnostics are unavailable', async () => {
  const logs = [];
  _queuePausedReasons.set(SLUG, staleReason());

  const result = await reconcileStaleStashPauseWithLiveGit({
    slug: SLUG,
    projectRoot: ROOT,
    reason: _queuePausedReasons.get(SLUG),
    runGitList: listResult('', 128, 'fatal: not a git repository'),
    setPauseState: setQueuePauseState,
    emit: () => {},
    logFn: message => logs.push(message),
  });

  assert.equal(result.action, 'diagnostic_unavailable');
  assert.equal(_queuePausedReasons.has(SLUG), false);
  assert.match(logs.join('\n'), /stale-stash pause cleared/);
});

test('every queue poll revalidates a system pause before it skips dispatch', () => {
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const revalidationAt = serverSource.indexOf('phase3:system-pause-revalidation:');
  const skipAt = serverSource.indexOf('continue;', revalidationAt);
  assert.ok(revalidationAt > 0, 'system pause revalidation must be present in the queue poll');
  assert.match(serverSource.slice(revalidationAt, skipAt), /scanQueueMergeMarkers\(slug\)/);
  assert.match(serverSource.slice(revalidationAt, skipAt), /queueGetProjectPauseState\(slug\)/);
});
