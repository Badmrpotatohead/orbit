import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLI_SESSION_LIFECYCLE,
  resolveCliSessionLifecycle,
} from '../src/cli-session-lifecycle.js';

const liveEntry = {
  pid: 4242,
  exitCode: null,
  queueRowId: 11217,
  launchAttemptId: 'run-new',
};

test('a verified live PID fences contradictory terminal projections', () => {
  const lifecycle = resolveCliSessionLifecycle({
    sessionId: 'orbit--q11217',
    activeEntry: liveEntry,
    queueRow: { id: 11217, status: 'completed', launch_attempt_id: 'run-new' },
    pidAlive: true,
    proposedEvent: { type: 'prompt-completed', generation: 'run-new' },
  });
  assert.equal(lifecycle.state, CLI_SESSION_LIFECYCLE.LIVE);
  assert.equal(lifecycle.terminal, false);
  assert.equal(lifecycle.allowTerminalEvent, false);
  assert.equal(lifecycle.rejectedTerminalEvent, 'authority-state-live');
});

test('durably tracked owner PID fences completion during an in-memory inventory gap', () => {
  const lifecycle = resolveCliSessionLifecycle({
    sessionId: 'orbit--q11217',
    queueRow: { id: 11217, status: 'completed', launch_attempt_id: 'run-new', owner_pid: 4242 },
    pidAlive: true,
    proposedEvent: { type: 'done', generation: 'run-new' },
  });
  assert.equal(lifecycle.state, CLI_SESSION_LIFECYCLE.LIVE);
  assert.equal(lifecycle.allowTerminalEvent, false);
});

test('a temporary process-inventory gap remains reconnecting for a nonterminal queue row', () => {
  const lifecycle = resolveCliSessionLifecycle({
    sessionId: 'orbit--q11217',
    queueRow: { id: 11217, status: 'running', launch_attempt_id: 'run-new' },
    proposedEvent: { type: 'done', generation: 'run-new' },
  });
  assert.equal(lifecycle.state, CLI_SESSION_LIFECYCLE.RECONNECTING);
  assert.equal(lifecycle.allowTerminalEvent, false);
});

test('an exited process with unsettled durable state is finalizing', () => {
  const lifecycle = resolveCliSessionLifecycle({
    sessionId: 'orbit--q11217',
    activeEntry: { ...liveEntry, exitCode: 0 },
    queueRow: { id: 11217, status: 'running', launch_attempt_id: 'run-new' },
    pidAlive: false,
  });
  assert.equal(lifecycle.state, CLI_SESSION_LIFECYCLE.FINALIZING);
  assert.equal(lifecycle.terminal, false);
});

test('durable terminal queue state authorizes completion only after the process is not live', () => {
  const lifecycle = resolveCliSessionLifecycle({
    sessionId: 'orbit--q11217',
    activeEntry: { ...liveEntry, exitCode: 0 },
    queueRow: { id: 11217, status: 'completed', launch_attempt_id: 'run-new' },
    pidAlive: false,
    proposedEvent: { type: 'exit', generation: 'run-new' },
  });
  assert.equal(lifecycle.state, CLI_SESSION_LIFECYCLE.COMPLETED);
  assert.equal(lifecycle.allowTerminalEvent, true);
});

test('an old incarnation cannot terminate the current session generation', () => {
  const lifecycle = resolveCliSessionLifecycle({
    sessionId: 'orbit--q11217',
    activeEntry: { ...liveEntry, exitCode: 0 },
    queueRow: { id: 11217, status: 'completed', launch_attempt_id: 'run-new' },
    pidAlive: false,
    proposedEvent: { type: 'prompt-completed', generation: 'run-old' },
  });
  assert.equal(lifecycle.terminal, true);
  assert.equal(lifecycle.allowTerminalEvent, false);
  assert.equal(lifecycle.rejectedTerminalEvent, 'stale-session-generation');
});
