import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';

import {
  deleteDevServerRecord,
  writeDevServerRecord,
} from '../src/dev-server-registry.js';
import {
  _clearServerStateForTests,
  getLogPath,
  startServer,
} from '../src/servers.js';

const projectPath = process.cwd();

async function spawnPortHolder() {
  const script = [
    "const net = require('node:net')",
    "const server = net.createServer()",
    "server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port, pid: process.pid })))",
    "process.on('SIGTERM', () => server.close(() => process.exit(0)))",
  ].join(';');
  const child = spawn(process.execPath, ['-e', script], {
    cwd: projectPath,
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const [chunk] = await once(child.stdout, 'data');
  const ready = JSON.parse(String(chunk).trim());
  return { child, ...ready };
}

async function stopHolder(child) {
  if (child.exitCode != null) return;
  child.kill('SIGTERM');
  await Promise.race([
    once(child, 'exit'),
    new Promise(resolve => setTimeout(resolve, 2000)),
  ]);
  if (child.exitCode == null) child.kill('SIGKILL');
}

function recordDetails(slug, name, holder, overrides = {}) {
  return {
    pid: holder.pid,
    command: 'node registered-server.mjs',
    cwd: projectPath,
    port: holder.port,
    startedAt: new Date().toISOString(),
    logPath: getLogPath(slug, name),
    ...overrides,
  };
}

test('matching registry holder makes Start a no-op adopted success', async (t) => {
  const holder = await spawnPortHolder();
  const slug = `port-adoptable-${process.pid}`;
  const name = 'app';
  const config = {
    name,
    command: 'node registered-server.mjs',
    cwd: '.',
    port: holder.port,
    _projectPath: projectPath,
  };
  writeDevServerRecord(slug, name, recordDetails(slug, name, holder));
  t.after(async () => {
    _clearServerStateForTests();
    deleteDevServerRecord(slug, name);
    await stopHolder(holder.child);
  });

  const result = await startServer(slug, name, config);
  assert.deepEqual(
    { ok: result.ok, pid: result.pid, adopted: result.adopted },
    { ok: true, pid: holder.pid, adopted: true },
  );
});

test('mismatched registry holder is classified as an Orbit orphan', async (t) => {
  const holder = await spawnPortHolder();
  const slug = `port-orphan-${process.pid}`;
  const name = 'app';
  writeDevServerRecord(slug, name, recordDetails(slug, name, holder, {
    command: 'node old-server.mjs',
  }));
  t.after(async () => {
    _clearServerStateForTests();
    deleteDevServerRecord(slug, name);
    await stopHolder(holder.child);
  });

  const result = await startServer(slug, name, {
    name,
    command: 'node new-server.mjs',
    cwd: '.',
    port: holder.port,
    _projectPath: projectPath,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'port_in_use_orbit_orphan');
  assert.equal(result.pid, holder.pid);
  assert.equal(result.holder.command, 'node old-server.mjs');
  assert.equal(holder.child.exitCode, null, 'classification must not terminate an Orbit orphan');
});

test('unregistered holder is classified as foreign with its PID', async (t) => {
  const holder = await spawnPortHolder();
  const slug = `port-foreign-${process.pid}`;
  const name = 'app';
  t.after(async () => {
    _clearServerStateForTests();
    await stopHolder(holder.child);
  });

  const result = await startServer(slug, name, {
    name,
    command: 'node should-not-start.mjs',
    cwd: '.',
    port: holder.port,
    _projectPath: projectPath,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'port_in_use_foreign');
  assert.equal(result.pid, holder.pid);
  assert.equal(result.holder.pid, holder.pid);
  assert.equal(holder.child.exitCode, null, 'classification must not terminate a foreign holder');
});
