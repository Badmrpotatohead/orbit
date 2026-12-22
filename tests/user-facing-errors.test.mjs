import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

const logDir = await mkdtemp(join(process.cwd(), '.tmp-user-facing-errors-'));
process.env.ORBIT_CONFIG_DIR = logDir;

const { getUserFacingErrorNotifications, toUserFacingError } = await import('../src/user-facing-errors.js');

test('logs raw diagnostics when technical details collapse to the generic error', async () => {
  try {
    const error = new Error('failed to write C:\\Projects\\Orbit\\context\\workflow.md');
    error.name = 'PermissionError';
    error.stack = `${error.name}: ${error.message}\n    at createProject (npw:createProject)`;
    error.channel = 'npw:createProject';

    const userFacing = toUserFacingError(error, 'electron-ipc');

    assert.equal(
      userFacing,
      'Something went wrong starting this prompt (ID: electron-ipc). Hit Retry. If the issue persists, contact support with this reference ID.',
    );
    assert.doesNotMatch(userFacing, /PermissionError|workflow\.md|npw:createProject/);

    const log = await readFile(join(logDir, 'orbit.log'), 'utf8');
    assert.match(log, /\[user-facing-error\]/);
    assert.match(log, /"referenceId":"electron-ipc"/);
    assert.match(log, /"channel":"npw:createProject"/);
    assert.match(log, /"name":"PermissionError"/);
    assert.match(log, /"message":"failed to write C:\\\\Projects\\\\Orbit\\\\context\\\\workflow\.md"/);
    assert.match(log, /"stack":"PermissionError: failed to write/);
  } finally {
    await rm(logDir, { recursive: true, force: true });
  }
});

test('operator projection redacts credentials and paths while deduplicating occurrences', () => {
  const error = new Error('GitHub OAuth failed password=hunter2 at C:\\Vault\\github\\oauth.json with ghp_abcdefghijklmnopqrstuvwxyz123456');
  error.stack = `${error.message}\n    at start (C:\\Vault\\github\\oauth.js:4:2)`;

  toUserFacingError(error, '7421');
  toUserFacingError(error, '7421');

  const entry = getUserFacingErrorNotifications().find(item => item.referenceId === '7421');
  assert.ok(entry);
  assert.equal(entry.occurrenceCount, 2);
  assert.match(entry.cause, /password=\[redacted\]/);
  assert.match(entry.cause, /\[path\]/);
  assert.match(entry.cause, /\[redacted token\]/);
  assert.doesNotMatch(JSON.stringify(entry), /hunter2|oauth\.json|ghp_abcdefghijklmnopqrstuvwxyz123456/);
});
