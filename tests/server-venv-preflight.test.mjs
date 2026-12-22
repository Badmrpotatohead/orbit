import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  _resetServerStateForTests,
  getServerStatuses,
  inspectVenvSpawnPreflight,
  startServer,
  stopServer,
} from '../src/servers.js';

const HOSTS = [
  { label: 'windows', platform: 'win32' },
  { label: 'posix-mac', platform: 'darwin' },
  { label: 'posix-linux', platform: 'linux' },
];

const HOME_FIXTURES = [
  { label: 'windows', home: 'C:\\Users\\orbit\\venv' },
  { label: 'posix-mac', home: '/Users/orbit/venv' },
  { label: 'posix-linux', home: '/usr/local/venv' },
  { label: 'unknown', home: 'mystery://venv' },
];

function makeRoot(name) {
  const root = join(tmpdir(), `orbit-venv-preflight-${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });
  return root;
}

function write(root, rel, content = '') {
  const file = join(root, ...rel.split('/'));
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true });
}

async function waitFor(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return null;
}

function hostLabelToPlatform(label) {
  return HOSTS.find((host) => host.label === label)?.platform || 'win32';
}

function matchingHomeForHost(label) {
  switch (label) {
    case 'windows': return 'C:\\Users\\orbit\\venv';
    case 'posix-mac': return '/Users/orbit/venv';
    case 'posix-linux': return '/usr/local/venv';
    default: return 'mystery://venv';
  }
}

function nonMatchingHomeForHost(label) {
  switch (label) {
    case 'windows': return '/Users/orbit/venv';
    case 'posix-mac': return '/usr/local/venv';
    case 'posix-linux': return '/Users/orbit/venv';
    default: return 'mystery://venv';
  }
}

function createVenvCommandFixture(root, home) {
  const venvScripts = join(root, '.venv', 'Scripts');
  mkdirSync(venvScripts, { recursive: true });
  writeFileSync(join(root, '.venv', 'pyvenv.cfg'), `home = ${home}\n`, 'utf8');
  writeFileSync(
    join(venvScripts, 'python.cmd'),
    `@echo off\r\nnode "${join(process.cwd(), 'tests', 'fixtures', 'hold-server.mjs')}"\r\n`,
    'utf8',
  );
  return join(venvScripts, 'python.cmd');
}

function getHostLabel() {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'posix-mac';
  return 'posix-linux';
}

test('inspectVenvSpawnPreflight classifies pyvenv.cfg homes across host platforms', () => {
  for (const homeFixture of HOME_FIXTURES) {
    const root = makeRoot(`helper-${homeFixture.label}`);
    try {
      const commandPath = createVenvCommandFixture(root, homeFixture.home);
      for (const host of HOSTS) {
        const result = inspectVenvSpawnPreflight(commandPath, root, host.platform);
        assert.ok(result, `expected preflight data for ${homeFixture.label} on ${host.label}`);
        assert.equal(result.homePlatform, homeFixture.label);
        assert.equal(result.hostPlatformClass, host.label);
        if (homeFixture.label === 'unknown') {
          assert.equal(result.blocked, false);
          assert.match(result.warning, /could not classify/i);
        } else if (homeFixture.label === host.label) {
          assert.equal(result.blocked, false);
          assert.equal(result.warning, null);
          assert.equal(result.blockedReason, null);
        } else {
          assert.equal(result.blocked, true);
          assert.match(result.blockedReason, /Rebuild it locally with: python -m venv/i);
        }
      }
    } finally {
      cleanup(root);
    }
  }
});

test('startServer blocks mismatched venv homes without spawning a child process', async () => {
  const hostLabel = getHostLabel();
  const root = makeRoot('blocked');
  const slug = `orbit-venv-blocked-${process.pid}`;
  const name = 'dev';
  const home = nonMatchingHomeForHost(hostLabel);

  try {
    const commandPath = createVenvCommandFixture(root, home);
    _resetServerStateForTests();

    const result = await startServer(slug, name, {
      command: commandPath,
      cwd: '.',
      _projectPath: root,
    });

    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.match(result.error, /Rebuild it locally with: python -m venv/i);

    const status = getServerStatuses(slug).find((row) => row.name === name);
    assert.ok(status);
    assert.equal(status.status, 'blocked');
    assert.equal(status.blockedHome, home);
    assert.equal(status.blockedReason, result.error);
    assert.equal(status.venvWarning, null);
    assert.equal(status.pid, null);
    assert.equal(status.lastCrash, null);
  } finally {
    _resetServerStateForTests();
    cleanup(root);
  }
});

test('startServer allows same-platform venvs and keeps unknown homes as warnings only', async () => {
  const hostLabel = getHostLabel();
  const root = makeRoot('allow-warn');
  const allowSlug = `orbit-venv-allow-${process.pid}`;
  const warnSlug = `orbit-venv-warn-${process.pid}`;
  const allowName = 'dev';
  const warnName = 'warn';
  const matchingHome = matchingHomeForHost(hostLabel);
  const unknownHome = 'mystery://venv';

  try {
    _resetServerStateForTests();

    const allowCommand = createVenvCommandFixture(join(root, 'allow'), matchingHome);
    const allowRoot = join(root, 'allow');
    const allowResult = await startServer(allowSlug, allowName, {
      command: allowCommand,
      cwd: '.',
      _projectPath: allowRoot,
    });
    assert.equal(allowResult.ok, true);
    const running = getServerStatuses(allowSlug).find((row) => row.name === allowName);
    assert.ok(running);
    assert.equal(running.status, 'running');
    assert.equal(running.venvWarning, null);
    await stopServer(allowSlug, allowName);

    const warnCommand = createVenvCommandFixture(join(root, 'warn'), unknownHome);
    const warnRoot = join(root, 'warn');
    const warnResult = await startServer(warnSlug, warnName, {
      command: warnCommand,
      cwd: '.',
      _projectPath: warnRoot,
    });
    assert.equal(warnResult.ok, true);
    const warned = getServerStatuses(warnSlug).find((row) => row.name === warnName);
    assert.ok(warned);
    assert.equal(warned.status, 'running');
    assert.match(warned.venvWarning || '', /could not classify/i);
    await stopServer(warnSlug, warnName);
  } finally {
    _resetServerStateForTests();
    cleanup(root);
  }
});

test('startServer spawns quoted absolute commands from paths containing spaces', async () => {
  const root = makeRoot('quoted absolute command');
  const slug = `orbit-quoted-command-${process.pid}`;
  const name = 'quoted';
  const shimDir = join(root, 'path with space');
  const marker = join(root, 'spawned.txt');
  const shim = join(shimDir, process.platform === 'win32' ? 'python.cmd' : 'python');

  try {
    mkdirSync(shimDir, { recursive: true });
    if (process.platform === 'win32') {
      writeFileSync(shim, `@echo off\r\necho %1>"${marker}"\r\n`, 'utf8');
    } else {
      writeFileSync(shim, `#!/bin/sh\necho "$1" > "${marker}"\n`, 'utf8');
      chmodSync(shim, 0o755);
    }

    _resetServerStateForTests();
    const result = await startServer(slug, name, {
      command: `"${shim}" --version`,
      cwd: '.',
      _projectPath: root,
    });

    assert.equal(result.ok, true);
    const spawned = await waitFor(() => {
      try { return readFileSync(marker, 'utf8'); } catch { return null; }
    });
    assert.equal(spawned.trim(), '--version');
  } finally {
    _resetServerStateForTests();
    cleanup(root);
  }
});

test('startServer reports crash_loop after auto-restart gives up', async () => {
  const root = makeRoot('crash-loop');
  const slug = `orbit-crash-loop-${process.pid}`;
  const name = 'boom';
  try {
    write(root, 'exit-fast.mjs', 'process.exit(1);\n');
    _resetServerStateForTests();
    const result = await startServer(slug, name, {
      command: `node ${join(root, 'exit-fast.mjs')}`,
      cwd: '.',
      _projectPath: root,
    });
    assert.equal(result.ok, true);

    const status = await waitFor(() => {
      const row = getServerStatuses(slug).find((item) => item.name === name);
      return row?.status === 'crash_loop' ? row : null;
    });
    assert.ok(status, 'expected crash_loop status after repeated crashes');
    assert.equal(status.status, 'crash_loop');
    assert.equal(status.crashLooped, true);
    assert.equal(status.pid, null);
  } finally {
    _resetServerStateForTests();
    cleanup(root);
  }
});
