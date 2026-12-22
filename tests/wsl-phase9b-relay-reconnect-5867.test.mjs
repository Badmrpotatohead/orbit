import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyRelayHandshakeResponse,
  RelayConnectionLifecycle,
} from '../src/relay-connection-lifecycle.js';
import { ProjectOperationWatchStateV1 } from '../src/project-operation-server-adapters.js';

class FakeClock {
  constructor() {
    this.time = 0;
    this.nextId = 0;
    this.timers = new Map();
  }

  now = () => this.time;

  setTimeout = (callback, delay) => {
    const timer = {
      id: ++this.nextId,
      at: this.time + Math.max(0, Number(delay) || 0),
      callback,
      unref() {},
    };
    this.timers.set(timer.id, timer);
    return timer;
  };

  clearTimeout = (timer) => {
    if (timer?.id) this.timers.delete(timer.id);
  };

  advance(milliseconds) {
    const target = this.time + milliseconds;
    while (true) {
      const next = [...this.timers.values()]
        .filter((timer) => timer.at <= target)
        .sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (!next) break;
      this.time = next.at;
      this.timers.delete(next.id);
      next.callback();
    }
    this.time = target;
  }
}

function lifecycle(clock, timeout = 100) {
  return new RelayConnectionLifecycle({
    connectTimeoutMs: timeout,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    now: clock.now,
  });
}

test('a WebSocket attempt that never settles expires and releases reconnect ownership', () => {
  const clock = new FakeClock();
  const owner = lifecycle(clock);
  const expired = [];
  const attempt = owner.begin({ id: 'never-opens' }, { onDeadline: (value) => expired.push(value.id) });
  assert.equal(owner.diagnostics().activeAttemptId, attempt.id);
  clock.advance(100);
  assert.deepEqual(expired, [attempt.id]);
  assert.deepEqual(owner.diagnostics(), {
    destroyed: false,
    activeAttemptId: null,
    activeAttemptState: null,
    deadlineOwned: false,
    retryOwned: false,
    retryId: null,
  });
});

test('late open, close, and error settlement from an expired generation cannot own the current socket', () => {
  const clock = new FakeClock();
  const owner = lifecycle(clock);
  const expired = owner.begin({ id: 'old' });
  clock.advance(100);
  const current = owner.begin({ id: 'current' });
  assert.equal(owner.markOpen(current), true);
  assert.equal(owner.markOpen(expired), false);
  assert.equal(owner.settle(expired, 'late-close'), false);
  assert.equal(owner.settle(expired, 'late-error'), false);
  assert.equal(owner.isCurrent(current), true);
  assert.equal(owner.diagnostics().activeAttemptState, 'open');
});

test('service restart cancels an establishing generation and permits one clean replacement', () => {
  const clock = new FakeClock();
  const owner = lifecycle(clock);
  const cancelled = [];
  const old = owner.begin({ id: 'before-restart' });
  owner.shutdown((attempt) => cancelled.push(attempt.id));
  assert.deepEqual(cancelled, [old.id]);
  assert.equal(owner.markOpen(old), false);
  owner.resume();
  const replacement = owner.begin({ id: 'after-restart' });
  assert.equal(owner.markOpen(replacement), true);
  assert.equal(owner.isCurrent(replacement), true);
});

test('simultaneous reconnect requests coalesce without suppressing the next legitimate retry', () => {
  const clock = new FakeClock();
  const owner = lifecycle(clock);
  const calls = [];
  assert.equal(owner.scheduleRetry(() => calls.push('first'), 10), true);
  assert.equal(owner.scheduleRetry(() => calls.push('duplicate'), 10), false);
  clock.advance(10);
  assert.deepEqual(calls, ['first']);
  assert.equal(owner.scheduleRetry(() => calls.push('next'), 10), true);
  clock.advance(10);
  assert.deepEqual(calls, ['first', 'next']);
});

test('a successful connection immediately before its deadline cancels expiration', () => {
  const clock = new FakeClock();
  const owner = lifecycle(clock);
  let expired = false;
  const attempt = owner.begin({ id: 'boundary' }, { onDeadline: () => { expired = true; } });
  clock.advance(99);
  assert.equal(owner.markOpen(attempt), true);
  clock.advance(1_000);
  assert.equal(expired, false);
  assert.equal(owner.isCurrent(attempt), true);
  assert.equal(clock.timers.size, 0);
});

test('authentication and protocol handshake rejection remain permanent and typed', () => {
  assert.deepEqual(classifyRelayHandshakeResponse(401), {
    retryable: false,
    code: 'authentication_rejected',
    message: 'Relay authentication was rejected.',
  });
  assert.deepEqual(classifyRelayHandshakeResponse(403), classifyRelayHandshakeResponse(401));
  assert.deepEqual(classifyRelayHandshakeResponse(426), {
    retryable: false,
    code: 'protocol_incompatible',
    message: 'The relay WebSocket protocol is incompatible.',
  });
  assert.equal(classifyRelayHandshakeResponse(503).retryable, true);
  assert.equal(classifyRelayHandshakeResponse(503).code, 'handshake_rejected');
});

test('controller shutdown during retry backoff releases every timer and owner', () => {
  const clock = new FakeClock();
  const owner = lifecycle(clock);
  let retried = false;
  owner.scheduleRetry(() => { retried = true; }, 50);
  owner.shutdown();
  clock.advance(500);
  assert.equal(retried, false);
  assert.equal(clock.timers.size, 0);
  assert.equal(owner.diagnostics().retryOwned, false);
  assert.equal(owner.diagnostics().activeAttemptId, null);
});

test('watcher interruption requires resubscription and stale replay cannot cross generations', () => {
  const beforeRestart = new ProjectOperationWatchStateV1();
  const initial = beforeRestart.subscribe('project-5867');
  beforeRestart.record('project-5867', { kind: 'change', relativePath: 'src/initial.js' });
  const initialReplay = beforeRestart.replay('project-5867', initial.id, initial.cursor, 10);
  assert.equal(initialReplay.data.events.length, 1);

  const afterRestart = new ProjectOperationWatchStateV1();
  const interrupted = afterRestart.replay('project-5867', initial.id, initialReplay.outputCursor, 10);
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.code, 'watch_interrupted');
  assert.equal(Object.hasOwn(interrupted, 'data'), false);

  const clock = new FakeClock();
  const owner = lifecycle(clock);
  const staleGeneration = owner.begin({ id: 'generation-1' });
  owner.markOpen(staleGeneration);
  owner.settle(staleGeneration, 'restarted');
  const authenticatedGeneration = owner.begin({ id: 'generation-2' });
  owner.markOpen(authenticatedGeneration);

  const accepted = [];
  const acceptReplay = (attempt, value) => {
    if (owner.isCurrent(attempt)) accepted.push(value);
  };
  acceptReplay(staleGeneration, { events: [{ sequence: 99 }] });

  const resubscribed = afterRestart.subscribe('project-5867');
  afterRestart.record('project-5867', { kind: 'change', relativePath: 'src/reconnected.js' });
  const currentReplay = afterRestart.replay('project-5867', resubscribed.id, resubscribed.cursor, 10);
  acceptReplay(authenticatedGeneration, currentReplay.data);
  assert.deepEqual(accepted, [{
    events: [{ sequence: 1, kind: 'change', relativePath: 'src/reconnected.js' }],
    resnapshotRequired: false,
  }]);
});

test('relay client wires the owned deadline into the production WebSocket path', async () => {
  const source = await import('node:fs/promises').then(({ readFile }) => (
    readFile(new URL('../src/relay-client.js', import.meta.url), 'utf8')
  ));
  assert.match(source, /handshakeTimeout:\s*DEFAULT_RELAY_CONNECT_TIMEOUT_MS \+ 1_000/);
  assert.match(source, /_connectionLifecycle\.begin\(ws/);
  assert.match(source, /_connectionLifecycle\.markOpen\(attempt\)/);
  assert.match(source, /_connectionLifecycle\.settle\(attempt, 'closed'\)/);
  assert.match(source, /Ignoring message from stale attempt/);
  assert.match(source, /classifyRelayHandshakeResponse\(response\.statusCode\)/);
});
