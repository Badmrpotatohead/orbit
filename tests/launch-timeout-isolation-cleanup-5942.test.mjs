import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');

function functionBody(name, nextName) {
  const start = source.indexOf(`async function ${name}`);
  const end = source.indexOf(`async function ${nextName}`, start + 1);
  assert.notEqual(start, -1, `${name} must exist`);
  assert.notEqual(end, -1, `${nextName} must follow ${name}`);
  return source.slice(start, end);
}

test('PROMPT #5942: a timed-out pre-registration launch retires isolation ownership before returning to pending', () => {
  const body = functionBody('_settleTimedOutLaunchClaim', '_failUnregisteredLaunchClaim');
  const retireAt = body.indexOf('_retireUnregisteredIsolationOwnership(claim)');
  const releaseAt = body.indexOf('queueRecordLaunchAttemptFailure(claim.rowId');

  assert.notEqual(retireAt, -1);
  assert.notEqual(releaseAt, -1);
  assert.ok(retireAt < releaseAt, 'worktree ownership must be retired before the row becomes retryable');
  assert.match(body, /claim\.retainLaunchOwnership = true;\s*return false;/);
});

test('PROMPT #5942: Codex worktree rule files are materialized before repository ownership is snapshotted', () => {
  const launchStart = spawnSource.indexOf('async function _spawnClaudeCodeImpl');
  const ruleWriteAt = spawnSource.indexOf('ensureAgentsMd(_executionRoot, projectConfig, slug)', launchStart);
  const snapshotAt = spawnSource.indexOf('provisionProtectedRunLaunch({', launchStart);

  assert.notEqual(ruleWriteAt, -1);
  assert.notEqual(snapshotAt, -1);
  assert.ok(ruleWriteAt < snapshotAt, 'Orbit-owned AGENTS.md/ORBIT.md rewrites must be part of the launch baseline');
  assert.equal(spawnSource.indexOf('ensureAgentsMd(codexCwd, projectConfig, slug)', launchStart), -1);
});
