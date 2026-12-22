import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  deleteDevServerRecord,
  inspectDevServerRecord,
  writeDevServerRecord,
} from '../src/dev-server-registry.js';
import {
  _clearServerStateForTests,
  _resetServerStateForTests,
  getLogPath,
  getServerStatuses,
  startServer,
  stopServer,
} from '../src/servers.js';

const projectPath = process.cwd();

function details(slug, name, overrides = {}) {
  return {
    pid: process.pid,
    command: 'node tests/fixtures/hold-server.mjs',
    cwd: projectPath,
    port: null,
    startedAt: new Date().toISOString(),
    logPath: getLogPath(slug, name),
    ...overrides,
  };
}

test('live matching record is classified and adopted', () => {
  const slug = `registry-live-${process.pid}`;
  const name = 'app';
  writeDevServerRecord(slug, name, details(slug, name));

  const inspected = inspectDevServerRecord(slug, name);
  assert.equal(inspected.state, 'live');
  assert.equal(inspected.verified, true);

  const [status] = getServerStatuses(slug, [{
    name,
    command: 'node tests/fixtures/hold-server.mjs',
    cwd: '.',
    _projectPath: projectPath,
  }]);
  assert.equal(status.status, 'running');
  assert.equal(status.adopted, true);
  assert.equal(status.pid, process.pid);

  _clearServerStateForTests();
  deleteDevServerRecord(slug, name);
});

test('live mismatched record is surfaced as orphaned without killing it', () => {
  const slug = `registry-orphan-${process.pid}`;
  const name = 'app';
  writeDevServerRecord(slug, name, details(slug, name, { command: 'node old-server.mjs' }));

  const [status] = getServerStatuses(slug, [{
    name,
    command: 'node new-server.mjs',
    cwd: '.',
    _projectPath: projectPath,
  }]);
  assert.equal(status.status, 'orphaned');
  assert.equal(status.orphaned, true);
  assert.equal(status.pid, process.pid);
  assert.equal(inspectDevServerRecord(slug, name).state, 'live');
  assert.equal(stopServer(slug, name).ok, false);
  assert.equal(inspectDevServerRecord(slug, name).state, 'live');

  _clearServerStateForTests();
  deleteDevServerRecord(slug, name);
});

test('dead signed record is reaped on first status request', () => {
  const slug = `registry-dead-${process.pid}`;
  const name = 'app';
  writeDevServerRecord(slug, name, details(slug, name, { pid: 2147483647 }));
  assert.equal(inspectDevServerRecord(slug, name).reason, 'pid-dead');

  const statuses = getServerStatuses(slug, [{
    name,
    command: 'node tests/fixtures/hold-server.mjs',
    cwd: '.',
    _projectPath: projectPath,
  }]);
  assert.deepEqual(statuses, []);
  assert.equal(inspectDevServerRecord(slug, name).state, 'missing');
  _clearServerStateForTests();
});

test('first status request adopts a surviving spawned child with the same PID', async (t) => {
  const slug = `registry-restart-${process.pid}`;
  const name = 'app';
  const config = {
    name,
    command: 'node tests/fixtures/hold-server.mjs',
    cwd: '.',
    _projectPath: projectPath,
  };

  const started = await startServer(slug, name, config);
  assert.equal(started.ok, true);
  assert.equal(Number.isInteger(started.pid), true);
  t.after(() => {
    try { stopServer(slug, name); } catch { /* best effort */ }
    _resetServerStateForTests();
    deleteDevServerRecord(slug, name);
  });

  _clearServerStateForTests();
  const [adopted] = getServerStatuses(slug, [config]);
  assert.equal(adopted.status, 'running');
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.pid, started.pid, 'adoption must retain the surviving child PID');

  const stopped = stopServer(slug, name);
  assert.equal(stopped.ok, true);
  assert.equal(inspectDevServerRecord(slug, name).state, 'missing');
});
