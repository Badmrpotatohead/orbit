import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = resolve('.');

test('three-project production launch recovery authority passes all responsiveness and cleanup gates', {
  timeout: 180_000,
}, async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    resolve(root, 'scripts', 'concurrent-launch-recovery-6801.mjs'),
  ], {
    cwd: root,
    windowsHide: true,
    timeout: 170_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const marker = String(stdout || '').split(/\r?\n/)
    .find(line => line.startsWith('ORBIT_RECOVERY_AUTHORITY '));
  assert.ok(marker, stdout);
  const result = JSON.parse(marker.slice('ORBIT_RECOVERY_AUTHORITY '.length));
  assert.equal(result.ok, true);
  assert.equal(result.projects.length, 3);
  assert.equal(result.rows, 6);
  assert.equal(result.deferredRows, 3);
  assert.equal(result.resumedRows, 3);
  assert.equal(result.requestOutcomes.timedOut, 0);
  assert.equal(Object.values(result.assertions).every(Boolean), true, JSON.stringify(result));
});
