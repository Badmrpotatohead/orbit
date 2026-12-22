import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CLAUDE_AUTH_EXPIRED_MID_RUN,
  buildClaudeAuthExpiredMidRunTerminalReason,
  createClaudeLiveAuthExpiryObserver,
} from '../src/claude-live-auth-expiry.js';
import { isClaudeAuthFailureFrame } from '../src/claude-auth-recovery.js';
import { deriveCompletionStatusDetails } from '../src/queue-finalization.js';
import { planLiveMonitorTermination } from '../src/live-monitor-termination.js';

test('exact Claude PTY Login expired bytes create one mid-run auth-expiry terminal reason', () => {
  const observed = [];
  const observer = createClaudeLiveAuthExpiryObserver({ onDetected: value => observed.push(value) });
  const frame = Buffer.from('\u001b[31mLogin expired · Please run /login\u001b[0m\r\n', 'utf8');

  const event = observer.observe(frame);
  assert.equal(event?.state, CLAUDE_AUTH_EXPIRED_MID_RUN);
  assert.match(event?.line || '', /Login expired .*Please run \/login/);
  assert.equal(observer.observe(frame), null, 'one observed frame must raise one notice/stop request');
  assert.equal(observed.length, 1);

  const reason = buildClaudeAuthExpiredMidRunTerminalReason({ line: event.line, observedAt: '2026-09-19T00:00:00.000Z' });
  assert.equal(reason.state, CLAUDE_AUTH_EXPIRED_MID_RUN);
  assert.equal(reason.evidence.line, event.line);
});

test('ordinary source text mentioning /login is not a Claude auth-failure frame', () => {
  const observer = createClaudeLiveAuthExpiryObserver();
  const ordinary = 'renderRoute("/login") is ordinary source code, not a Claude CLI auth frame';
  assert.equal(isClaudeAuthFailureFrame(ordinary), false);
  assert.equal(observer.observe(Buffer.from(ordinary)), null);
  assert.equal(observer.detected, false);
});

test('the shared classifier recognizes the 401 invalid-credentials frame', () => {
  assert.equal(isClaudeAuthFailureFrame('API Error: 401 Invalid authentication credentials.'), true);
});

test('counters, source lines, and unrelated 401 text never raise a logout observation', () => {
  const observer = createClaudeLiveAuthExpiryObserver();
  for (const line of [
    '401    return { examined: rows.length, reconciled, ambiguous };',
    '…Actualizing…●401',
    '↓ 401 tokens',
    '(401s)',
    'const value = "401";',
    'API Error: 401 rate limit reached',
  ]) {
    assert.equal(isClaudeAuthFailureFrame(line), false, line);
    assert.equal(observer.observe(Buffer.from(`${line}\r\n`)), null, line);
  }
  for (let i = 0; i < 100; i += 1) {
    assert.equal(observer.observe(Buffer.from(`…Actualizing…●401\r↓ 401 tokens\r(401s)\r`)), null);
  }
  assert.equal(observer.detected, false);
});

test('genuine logout frame is found per line across chunks and stripped OSC titles', () => {
  const observer = createClaudeLiveAuthExpiryObserver();
  assert.equal(observer.observe(Buffer.from('\u001b]0;counter 401')), null);
  assert.equal(observer.observe(Buffer.from('\u0007\u001b[31mAPI Error: 401 Invalid authen')), null);
  const event = observer.observe(Buffer.from('tication credentials.\u001b[0m\r\n'));
  assert.equal(event?.line, 'API Error: 401 Invalid authentication credentials.');
  assert.equal(isClaudeAuthFailureFrame(event.line), true, '/usage shares the same frame classifier');
  observer.reset();
  assert.equal(observer.observe(Buffer.from('Please run /login\r\n'))?.state, CLAUDE_AUTH_EXPIRED_MID_RUN);
});

test('auth fragments on separate screen lines cannot combine into a logout frame', () => {
  const observer = createClaudeLiveAuthExpiryObserver();
  assert.equal(observer.observe(Buffer.from('API Error: 401\r\n')), null);
  assert.equal(observer.observe(Buffer.from('authentication counter updated\r\n')), null);
  assert.equal(isClaudeAuthFailureFrame('API Error: 401\nauthentication counter updated'), false);
});

test('a verified stop with a reachable commit remains settleable from git', () => {
  const settled = deriveCompletionStatusDetails({
    status: 'failed',
    killedByMonitor: true,
    hasResolvedCommit: true,
  });
  assert.equal(settled.status, 'partial');
});

test('the existing verified live-stop path accepts the auth-expiry stop kind', () => {
  const row = {
    id: 7656,
    project: 'orbit',
    status: 'running',
    launch_attempt_id: 'attempt-7656',
    owner_pid: 4242,
    owner_session_id: 'orbit--q7656',
  };
  const entry = {
    queueRowId: 7656,
    slug: 'orbit',
    sessionId: 'orbit--q7656',
    launchAttemptId: 'attempt-7656',
    pid: 4242,
    exitCode: null,
  };
  const planned = planLiveMonitorTermination({
    row,
    entry,
    activeEntry: entry,
    sessionId: entry.sessionId,
    launchAttemptId: entry.launchAttemptId,
    kind: 'auth',
    reason: 'Claude login expired mid-run',
    provider: 'claude',
  });
  assert.equal(planned.action, 'terminate');
  assert.equal(planned.request.kind, 'auth');
});
