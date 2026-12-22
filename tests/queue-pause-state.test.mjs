import test from 'node:test';
import assert from 'node:assert/strict';

import { hasLiveSessionForSlugInSessions, setQueuePauseState, _queuePausedReasons } from '../src/server.js';
import { SseSequenceHub } from '../src/sse-sequence.js';

const TEST_SLUG = 'test-slug';

test.afterEach(() => {
  _queuePausedReasons.delete(TEST_SLUG);
});

test('setQueuePauseState: clean->clean produces no transition', () => {
  _queuePausedReasons.delete(TEST_SLUG);
  const events = [];
  const result = setQueuePauseState(TEST_SLUG, null, event => events.push(event));

  assert.equal(result.changed, false);
  assert.equal(events.length, 0);
});

test('setQueuePauseState: clean->paused emits and reports change', () => {
  _queuePausedReasons.delete(TEST_SLUG);
  const events = [];
  const result = setQueuePauseState(TEST_SLUG, 'merge_markers', event => events.push(event));

  assert.equal(result.changed, true);
  assert.equal(result.previousReason, null);
  assert.equal(result.currentReason, 'merge_markers');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'queue-paused');
  assert.equal(events[0].project, TEST_SLUG);
  assert.equal(events[0].reason, 'merge_markers');
});

test('setQueuePauseState: paused->paused with the same reason is a no-op', () => {
  _queuePausedReasons.set(TEST_SLUG, 'merge_markers');
  const events = [];
  const result = setQueuePauseState(TEST_SLUG, 'merge_markers', event => events.push(event));

  assert.equal(result.changed, false);
  assert.equal(result.previousReason, 'merge_markers');
  assert.equal(result.currentReason, 'merge_markers');
  assert.equal(events.length, 0);
});

test('setQueuePauseState: paused->paused with a different reason emits', () => {
  _queuePausedReasons.set(TEST_SLUG, 'merge_markers');
  const events = [];
  const result = setQueuePauseState(TEST_SLUG, 'stash_conflict', event => events.push(event));

  assert.equal(result.changed, true);
  assert.equal(result.previousReason, 'merge_markers');
  assert.equal(result.currentReason, 'stash_conflict');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'queue-paused');
  assert.equal(events[0].reason, 'stash_conflict');
});

test('setQueuePauseState: paused->clean emits and reports change', () => {
  _queuePausedReasons.set(TEST_SLUG, 'merge_markers');
  const events = [];
  const result = setQueuePauseState(TEST_SLUG, null, event => events.push(event));

  assert.equal(result.changed, true);
  assert.equal(result.previousReason, 'merge_markers');
  assert.equal(result.currentReason, null);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'queue-unpaused');
  assert.equal(events[0].project, TEST_SLUG);
});

test('setQueuePauseState: emits to SSE only on transitions', () => {
  _queuePausedReasons.delete(TEST_SLUG);
  const events = [];
  const emit = event => events.push(event);

  setQueuePauseState(TEST_SLUG, 'merge_markers', emit);
  setQueuePauseState(TEST_SLUG, 'merge_markers', emit);
  setQueuePauseState(TEST_SLUG, null, emit);

  assert.equal(events.length, 2);
  assert.deepEqual(events.map(event => event.type), ['queue-paused', 'queue-unpaused']);
});

test('hasLiveSessionForSlugInSessions: detects any live entry for the slug', () => {
  const sessions = new Map([
    ['manual', { slug: TEST_SLUG, pid: 1234, exitCode: null }],
    ['finished', { slug: TEST_SLUG, pid: 1235, exitCode: 0 }],
    ['other', { slug: 'other-project', pid: 1236, exitCode: null }],
  ]);

  assert.equal(hasLiveSessionForSlugInSessions(TEST_SLUG, sessions), true);
  assert.equal(hasLiveSessionForSlugInSessions('missing', sessions), false);
  assert.equal(hasLiveSessionForSlugInSessions(TEST_SLUG, new Map([['stopped', { slug: TEST_SLUG, pid: null, exitCode: null }]])), false);
});

test('setQueuePauseState: object payloads compare by stable reason code', () => {
  _queuePausedReasons.delete(TEST_SLUG);
  const events = [];
  const emit = event => events.push(event);

  setQueuePauseState(TEST_SLUG, { reason: 'merge_conflict_markers', files: ['a.js'], detectedAt: 'first' }, emit);
  setQueuePauseState(TEST_SLUG, { reason: 'merge_conflict_markers', files: ['a.js'], detectedAt: 'second' }, emit);

  assert.equal(events.length, 1);
  assert.deepEqual(_queuePausedReasons.get(TEST_SLUG), {
    reason: 'merge_conflict_markers',
    files: ['a.js'],
    detectedAt: 'second',
  });
});

test('SseSequenceHub replay skips queue pause transition events', () => {
  const hub = new SseSequenceHub();
  hub.publish({ type: 'queue-paused', project: TEST_SLUG });
  hub.publish({ type: 'queue-updated', project: TEST_SLUG });
  hub.publish({ type: 'queue-unpaused', project: TEST_SLUG });

  const writes = [];
  const res = {
    writableEnded: false,
    destroyed: false,
    write: frame => writes.push(frame),
  };

  const replayed = hub.replayAfter(res, 0);

  assert.deepEqual(replayed.map(event => event.type), ['queue-updated']);
  assert.equal(writes.length, 1);
  assert.match(writes[0], /"type":"queue-updated"/);
  assert.doesNotMatch(writes[0], /queue-paused|queue-unpaused/);
});
