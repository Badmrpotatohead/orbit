import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const bridge = new URL('../scripts/agy-hook-dcg-bridge.cjs', import.meta.url);
const { evaluatePayload } = createRequire(import.meta.url)(fileURLToPath(bridge));

function invoke(payload, env = {}) {
  const result = spawnSync(process.execPath, [fileURLToPath(bridge)], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return { response: JSON.parse(result.stdout), stderr: result.stderr };
}

function shellPayload(command) {
  return { toolCall: { name: 'run_command', args: { CommandLine: command } }, conversationId: 'agy-session' };
}

test('destructive commands are denied by the dcg bridge', () => {
  let received;
  const result = evaluatePayload(shellPayload('git reset --hard'), (input) => {
    received = input;
    return { allowed: false, error: 'Command blocked by destructive-command guard: reset is destructive' };
  });
  assert.equal(received.command, 'git reset --hard');
  assert.deepEqual(result.response, { decision: 'deny', reason: 'Command blocked by destructive-command guard: reset is destructive' });
});

test('benign commands are allowed by the dcg bridge', () => {
  const result = evaluatePayload(shellPayload('git status'), () => ({ allowed: true }));
  assert.deepEqual(result.response, { decision: 'allow' });
});

test('non-shell tools are allowed without invoking dcg', () => {
  const result = evaluatePayload({ toolCall: { name: 'view_file', args: { AbsolutePath: 'C:\\example.txt' } } }, () => {
    throw new Error('dcg must not run for non-shell tools');
  });
  assert.deepEqual(result.response, { decision: 'allow' });
});

test('an unavailable dcg denies commands fail-closed', () => {
  const { response } = invoke(shellPayload('git status'), { ORBIT_DCG_BINARY: 'definitely-not-installed-dcg' });
  assert.equal(response.decision, 'deny');
  assert.match(response.reason, /invalid decision|failed|ENOENT/i);
});
