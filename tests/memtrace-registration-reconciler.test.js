import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { ensureAllProjectsRegistered } from '../src/memtrace-proxy.js';

// _detectMemtraceBin (src/memtrace-proxy.js) branches on process.platform: on
// win32 it runs `where memtrace.cmd` and resolves the native Rust binary out
// of the npm package's win32-x64 folder; on every other platform it runs
// `which memtrace` and uses that resolved path directly as the executable.
// The fake install (and the `exe` these tests expect execFileAsync to be
// called with) has to mirror whichever branch actually runs on the host the
// test executes on, or the assertions describe Windows-only behavior.
function createFakeMemtraceInstall() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-memtrace-'));
  if (process.platform === 'win32') {
    const cmdPath = join(root, 'memtrace.cmd');
    const nativePath = join(root, 'node_modules', 'memtrace', 'node_modules', '@memtrace', 'win32-x64', 'bin', 'memtrace.exe');
    mkdirSync(join(root, 'node_modules', 'memtrace', 'node_modules', '@memtrace', 'win32-x64', 'bin'), { recursive: true });
    writeFileSync(cmdPath, '@echo off\r\n', 'utf8');
    writeFileSync(nativePath, '', 'utf8');
    return { whichOutput: cmdPath, exe: nativePath };
  }
  const binPath = join(root, 'memtrace');
  writeFileSync(binPath, '#!/bin/sh\n', { mode: 0o755 });
  return { whichOutput: binPath, exe: binPath };
}

// Project/workspace paths must be absolute on whatever platform the test is
// running on. path.resolve() (used internally by _projectEntries and
// ensureAllProjectsRegistered) is a no-op on an already-absolute path for the
// host platform, but a hardcoded Windows-style "C:\..." literal is NOT
// absolute under POSIX path rules, so on macOS/Linux it gets silently
// rewritten with a cwd prefix — breaking every exact-string assertion below.
const PROJECTS_ROOT = process.platform === 'win32' ? 'C:\\Sivants Projects' : '/Sivants Projects';
const ORBIT_PROJECT_PATH = join(PROJECTS_ROOT, 'Orbit');
const BLC_PROJECT_PATH = join(PROJECTS_ROOT, 'BLC');

test('registration jobs are serialized with concurrency 1 and parent workspace cwd', async () => {
  const originalFetch = globalThis.fetch;
  const { whichOutput, exe: expectedExe } = createFakeMemtraceInstall();
  const calls = [];
  let active = 0;
  let maxActive = 0;

  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/health') {
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    }
    if (pathname === '/api/repos') {
      return new Response(JSON.stringify({ repos: [] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    await ensureAllProjectsRegistered({
      orbit: { path: ORBIT_PROJECT_PATH },
      blc: { path: BLC_PROJECT_PATH },
    }, {
      log: () => {},
      workspacePath: PROJECTS_ROOT,
      projectRoot: ORBIT_PROJECT_PATH,
      maxAttempts: 1,
      execFileSync: () => `${whichOutput}\r\n`,
      execFileAsync: async (exe, args, opts) => {
        active++;
        maxActive = Math.max(maxActive, active);
        calls.push({ exe, args, cwd: opts.cwd, windowsHide: opts.windowsHide });
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return { stdout: '', stderr: '' };
      },
    });

    assert.equal(maxActive, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].exe, expectedExe);
    assert.equal(calls[0].cwd, PROJECTS_ROOT);
    assert.deepEqual(calls[0].args, ['index', ORBIT_PROJECT_PATH, '--workspace', PROJECTS_ROOT]);
    assert.equal(calls.every(call => call.windowsHide === true), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('daemon-unreachable reconciliation does not call memtrace index', async () => {
  const originalFetch = globalThis.fetch;
  const { whichOutput } = createFakeMemtraceInstall();
  let indexCalls = 0;

  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/health') {
      return new Response(JSON.stringify({ status: 'starting' }), { status: 503 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const result = await ensureAllProjectsRegistered({
      orbit: { path: ORBIT_PROJECT_PATH },
    }, {
      log: () => {},
      workspacePath: PROJECTS_ROOT,
      projectRoot: ORBIT_PROJECT_PATH,
      maxAttempts: 1,
      execFileSync: () => `${whichOutput}\r\n`,
      execFileAsync: async () => {
        indexCalls++;
      },
    });

    assert.equal(result, false);
    assert.equal(indexCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('health is checked immediately before each registration job', async () => {
  const originalFetch = globalThis.fetch;
  const { whichOutput } = createFakeMemtraceInstall();
  const events = [];

  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/health') {
      events.push('health');
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    }
    if (pathname === '/api/repos') {
      events.push('repos');
      return new Response(JSON.stringify({ repos: [] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    await ensureAllProjectsRegistered({
      orbit: { path: ORBIT_PROJECT_PATH },
      blc: { path: BLC_PROJECT_PATH },
    }, {
      log: () => {},
      workspacePath: PROJECTS_ROOT,
      projectRoot: ORBIT_PROJECT_PATH,
      maxAttempts: 1,
      execFileSync: () => `${whichOutput}\r\n`,
      execFileAsync: async () => {
        events.push('index');
        return { stdout: '', stderr: '' };
      },
    });

    assert.equal(events.filter(event => event === 'index').length, 2);
    const indexPositions = events
      .map((event, index) => event === 'index' ? index : -1)
      .filter(index => index >= 0);
    assert.deepEqual(indexPositions.map(index => events[index - 1]), ['health', 'health']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('registered repos with no searchable index data get a targeted reindex', async () => {
  const originalFetch = globalThis.fetch;
  const { whichOutput, exe: expectedExe } = createFakeMemtraceInstall();
  const calls = [];
  const logs = [];

  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/health') {
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    }
    if (pathname === '/api/repos') {
      return new Response(JSON.stringify({
        repos: [
          { repo_id: 'Orbit', path: ORBIT_PROJECT_PATH, file_count: 0 },
          { repo_id: 'BLC', path: BLC_PROJECT_PATH, file_count: 42 },
        ],
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const result = await ensureAllProjectsRegistered({
      orbit: { path: ORBIT_PROJECT_PATH },
      blc: { path: BLC_PROJECT_PATH },
    }, {
      log: (msg) => logs.push(msg),
      workspacePath: PROJECTS_ROOT,
      projectRoot: ORBIT_PROJECT_PATH,
      maxAttempts: 1,
      execFileSync: () => `${whichOutput}\r\n`,
      execFileAsync: async (exe, args, opts) => {
        calls.push({ exe, args, cwd: opts.cwd });
        return { stdout: '', stderr: '' };
      },
    });

    assert.equal(result, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].exe, expectedExe);
    assert.equal(calls[0].cwd, PROJECTS_ROOT);
    assert.deepEqual(calls[0].args, ['index', ORBIT_PROJECT_PATH, '--workspace', PROJECTS_ROOT]);
    assert.ok(logs.some((line) => line.includes('no searchable index data; forcing targeted reindex')));
    assert.ok(logs.some((line) => line.includes('targeted reindex queued for registered project with no searchable index data')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
