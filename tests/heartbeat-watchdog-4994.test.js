import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateToolActivity, resolveAuthoritativeLivenessComplexity, resolveLivenessExecutionRoot } from '../src/heartbeat-watchdog.js';
test('authoritative complexity and execution-root metadata survive advisory-only watchdog', () => {
  assert.equal(resolveAuthoritativeLivenessComplexity({ metadata: { complexity: 'high' } }).complexity, 'high');
  assert.equal(resolveLivenessExecutionRoot({ entry: { _agentSpawnCwd: process.cwd() } }).executionRoot, process.cwd());
  const notice = evaluateToolActivity({ sessionStartMs: 1, nowMs: 15 * 60_000 + 1, complexity: 'high' });
  assert.equal(notice.action, 'notify');
  assert.equal(notice.reason, 'no tool activity');
  assert.equal(evaluateToolActivity({ sessionStartMs: 1, nowMs: 90 * 60_000 + 1, complexity: 'high', alreadyNotified: true }).action, 'escalate');
});
