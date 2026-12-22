import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  evaluateSessionTimeoutPolicy,
  evaluateStuckSessionAlertPolicy,
} from '../src/server.js';

test('stuck alert threshold notifies an active long-running session without terminating it', () => {
  const stuck = evaluateStuckSessionAlertPolicy({
    ageMinutes: 31,
    silentMinutes: 0.2,
    warnMinutes: 15,
    alertMinutes: 30,
  });
  const timeout = evaluateSessionTimeoutPolicy({
    ageMinutes: 31,
    idleMinutes: 0.2,
    inactivityLimitMinutes: 10,
    maxRuntimeMinutes: 120,
    hadOutput: true,
  });

  assert.equal(stuck.shouldAlert, true);
  assert.equal(stuck.shouldTerminate, false);
  assert.equal(stuck.timeStuck, true);
  assert.equal(stuck.logStuck, false);
  assert.equal(timeout.shouldTerminate, false);
});

test('silent-stuck detection remains alert-only while inactivity retains termination authority', () => {
  const stuck = evaluateStuckSessionAlertPolicy({
    ageMinutes: 20,
    silentMinutes: 16,
    warnMinutes: 15,
    alertMinutes: 30,
  });
  const timeout = evaluateSessionTimeoutPolicy({
    ageMinutes: 20,
    idleMinutes: 16,
    inactivityLimitMinutes: 10,
    maxRuntimeMinutes: 120,
    hadOutput: true,
  });

  assert.equal(stuck.shouldAlert, true);
  assert.equal(stuck.shouldTerminate, false);
  assert.equal(stuck.logStuck, true);
  assert.equal(timeout.shouldTerminate, true);
  assert.equal(timeout.reason, 'inactivity');
});

test('max runtime still terminates an active session independently of stuck alerts', () => {
  const stuck = evaluateStuckSessionAlertPolicy({
    ageMinutes: 121,
    silentMinutes: 0.1,
    warnMinutes: 15,
    alertMinutes: 30,
  });
  const timeout = evaluateSessionTimeoutPolicy({
    ageMinutes: 121,
    idleMinutes: 0.1,
    inactivityLimitMinutes: 10,
    maxRuntimeMinutes: 120,
    hadOutput: true,
  });

  assert.equal(stuck.shouldAlert, true);
  assert.equal(stuck.shouldTerminate, false);
  assert.equal(timeout.shouldTerminate, true);
  assert.equal(timeout.reason, 'max-runtime');
});

test('stuck alert emits only once for an already-alerted session', () => {
  const stuck = evaluateStuckSessionAlertPolicy({
    ageMinutes: 45,
    silentMinutes: 20,
    warnMinutes: 15,
    alertMinutes: 30,
    alreadyAlerted: true,
  });

  assert.equal(stuck.shouldAlert, false);
  assert.equal(stuck.shouldTerminate, false);
});

test('dashboard stuck-session event tells the user the session is still running', () => {
  const source = readFileSync('src/dashboard.html', 'utf8');
  const start = source.indexOf("_sseRouter.on('stuck-session'");
  const end = source.indexOf("_sseRouter.on('apollo-taskbar'", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const handler = source.slice(start, end);
  assert.match(handler, /showToast\(/);
  assert.match(handler, /Session is still running\./);
});

test('Phase 2 has no termination path while Phase 1.7 retains monitor termination authority', () => {
  const source = readFileSync('src/server.js', 'utf8');
  const phase17Start = source.indexOf('Phase 1.7: Session timeouts');
  const phase2Start = source.indexOf('Phase 2: Stuck session detection');
  const phase25Start = source.indexOf('Phase 2.5: Ghost entry detection', phase2Start);
  assert.notEqual(phase17Start, -1);
  assert.notEqual(phase2Start, -1);
  assert.notEqual(phase25Start, -1);

  const phase17 = source.slice(phase17Start, phase2Start);
  const phase2 = source.slice(phase2Start, phase25Start);
  assert.match(phase17, /_requestLiveMonitorTermination\(/);
  assert.doesNotMatch(phase17, /writeTerminalFailureCompletionEntry\(/);
  assert.match(phase2, /broadcastDeployEvent\(\{ type: 'stuck-session'/);
  assert.doesNotMatch(phase2, /killProcessTree\(/);
  assert.doesNotMatch(phase2, /writeTerminalFailureCompletionEntry\(/);
  assert.doesNotMatch(phase2, /releaseLock\(/);
});
