import assert from 'node:assert/strict';
import { existsSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  _resetServerStateForTests,
  augmentServerStatus,
  dismissLastCrash,
  getCrashPath,
  getServerStatuses,
  startServer,
} from '../src/servers.js';

function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const value = predicate();
        if (value) return resolve(value);
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - started > timeoutMs) {
        return reject(new Error('Timed out waiting for condition'));
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

test('managed server first crash stderr is persisted and rehydrated', async () => {
  const slug = 'orbit-test-lastcrash';
  const name = `boom-${process.pid}`;
  const crashPath = getCrashPath(slug, name);
  rmSync(crashPath, { force: true });
  _resetServerStateForTests();

  const result = await startServer(slug, name, {
    command: 'node tests/fixtures/crash-server.mjs',
    cwd: '.',
    _projectPath: process.cwd(),
  });
  assert.equal(result.ok, true);

  const crashed = await waitFor(() => {
    const status = getServerStatuses(slug).find(s => s.name === name);
    return status?.lastCrash?.stderrTail?.includes('boom') ? status : null;
  });

  assert.equal(crashed.status, 'crashed');
  assert.equal(crashed.lastCrash.exitCode, 103);
  assert.match(crashed.lastCrash.stderrTail, /boom/);
  assert.equal(existsSync(crashPath), true);

  const sidecar = JSON.parse(readFileSync(crashPath, 'utf8'));
  assert.equal(sidecar.exitCode, 103);
  assert.match(sidecar.stderrTail, /boom/);

  _resetServerStateForTests();
  const rehydrated = augmentServerStatus({
    slug,
    name,
    status: 'stopped',
    pid: null,
    port: null,
    uptime: null,
    command: 'node tests/fixtures/crash-server.mjs',
  });
  assert.equal(rehydrated.lastCrash.exitCode, 103);
  assert.match(rehydrated.lastCrash.stderrTail, /boom/);

  rmSync(crashPath, { force: true });
  _resetServerStateForTests();
});

test('previous crash dismissal persists without hiding a current crash', () => {
  const slug = 'orbit-test-dismiss-lastcrash';
  const name = `dismiss-${process.pid}`;
  const crashPath = getCrashPath(slug, name);
  const record = { current: false, exitCode: 1, stderrTail: 'old crash' };
  writeFileSync(crashPath, `${JSON.stringify(record)}\n`, 'utf8');

  const dismissed = dismissLastCrash(slug, name);
  assert.equal(dismissed.ok, true);
  assert.equal(JSON.parse(readFileSync(crashPath, 'utf8')).dismissed, true);

  writeFileSync(crashPath, `${JSON.stringify({ ...record, current: true, dismissed: true })}\n`, 'utf8');
  const current = dismissLastCrash(slug, name);
  assert.equal(current.ok, false);
  assert.equal(current.status, 409);
  assert.equal(JSON.parse(readFileSync(crashPath, 'utf8')).dismissed, true);

  rmSync(crashPath, { force: true });
});
