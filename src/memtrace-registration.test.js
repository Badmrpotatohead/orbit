import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import {
  MEMTRACE_EXCLUDE_PATTERNS,
  ensureAllProjectsRegistered,
  getMemtraceRegistrationDiagnostics,
  reindexMemtraceProject,
} from './memtrace-proxy.js';

const ROOT = 'C:\\Sivants Projects\\Orbit';
const TMP = join(ROOT, '.orbit-test', 'memtrace-registration');

function makeNativeBin(name = 'with-exclude') {
  const cmdPath = join(TMP, name, 'memtrace.cmd');
  const nativeBin = join(TMP, name, 'node_modules', 'memtrace', 'node_modules', '@memtrace', 'win32-x64', 'bin', 'memtrace.exe');
  mkdirSync(dirname(cmdPath), { recursive: true });
  mkdirSync(dirname(nativeBin), { recursive: true });
  writeFileSync(cmdPath, '@echo off\r\n', 'utf8');
  writeFileSync(nativeBin, '', 'utf8');
  return { cmdPath, nativeBin };
}

function mockFetch({ repoAfterIndex = null } = {}) {
  let reposCalls = 0;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/health') {
      return { ok: true, json: async () => ({ status: 'ok' }) };
    }
    if (pathname === '/api/repos') {
      reposCalls += 1;
      return {
        ok: true,
        json: async () => (reposCalls > 1 && repoAfterIndex ? [repoAfterIndex] : []),
      };
    }
    return { ok: false, json: async () => ({}) };
  };
  return () => { globalThis.fetch = previousFetch; };
}

test('ensureAllProjectsRegistered defers full index until the queue is idle', async () => {
  rmSync(TMP, { recursive: true, force: true });
  const { cmdPath } = makeNativeBin('idle-gate');
  const restoreFetch = mockFetch();
  const calls = [];
  let idleChecks = 0;
  const logs = [];
  try {
    const ok = await ensureAllProjectsRegistered({ orbit: { path: ROOT } }, {
      workspacePath: ROOT,
      projectRoot: ROOT,
      log: (msg) => logs.push(msg),
      maxAttempts: 1,
      idleGateDelayMs: 1,
      queueIdle: () => {
        idleChecks += 1;
        return idleChecks > 1 ? { idle: true } : { idle: false, runningCount: 1, reason: 'prompt queue has running rows' };
      },
      execFileSync: (exe, args) => {
        if (exe === 'where' && args[0] === 'memtrace.cmd') return `${cmdPath}\r\n`;
        return 'Usage: memtrace index [OPTIONS]\n  --exclude <PATTERN>\n';
      },
      execFileAsync: async (exe, args) => {
        calls.push({ exe, args });
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.ok(idleChecks >= 2);
    assert.ok(logs.some((line) => line.includes('deferred until prompt queue is idle')));
  } finally {
    restoreFetch();
    rmSync(TMP, { recursive: true, force: true });
  }
});

test('ensureAllProjectsRegistered passes Orbit excludes only when the CLI advertises support', async () => {
  rmSync(TMP, { recursive: true, force: true });
  const { cmdPath } = makeNativeBin('exclude-support');
  const restoreFetch = mockFetch();
  const calls = [];
  try {
    await ensureAllProjectsRegistered({ orbit: { path: ROOT } }, {
      workspacePath: ROOT,
      projectRoot: ROOT,
      log: () => {},
      maxAttempts: 1,
      execFileSync: (exe, args) => {
        if (exe === 'where' && args[0] === 'memtrace.cmd') return `${cmdPath}\r\n`;
        return 'Usage: memtrace index [OPTIONS]\n  --exclude <PATTERN>\n';
      },
      execFileAsync: async (exe, args) => {
        calls.push(args);
        return { stdout: '', stderr: '' };
      },
    });
    const args = calls[0];
    assert.ok(args.includes('--exclude'));
    assert.ok(MEMTRACE_EXCLUDE_PATTERNS.every((pattern) => args.includes(pattern)));
  } finally {
    restoreFetch();
    rmSync(TMP, { recursive: true, force: true });
  }
});

test('ensureAllProjectsRegistered gap-warns when excludes are unsupported and warns on artifact-sized coverage', async () => {
  rmSync(TMP, { recursive: true, force: true });
  const { cmdPath } = makeNativeBin('exclude-gap');
  const restoreFetch = mockFetch({ repoAfterIndex: { repo_id: 'Orbit', path: resolve(ROOT), file_count: 60_001 } });
  const calls = [];
  const logs = [];
  try {
    await ensureAllProjectsRegistered({ orbit: { path: ROOT } }, {
      workspacePath: ROOT,
      projectRoot: ROOT,
      log: (msg) => logs.push(msg),
      maxAttempts: 1,
      execFileSync: (exe, args) => {
        if (exe === 'where' && args[0] === 'memtrace.cmd') return `${cmdPath}\r\n`;
        return 'Usage: memtrace index [OPTIONS]\n';
      },
      execFileAsync: async (exe, args) => {
        calls.push(args);
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].includes('--exclude'), false);
    assert.ok(logs.some((line) => line.includes('no verified --exclude support') || line.includes('does not advertise --exclude support')));
    assert.ok(logs.some((line) => line.includes('indexed file count is 60001')));
  } finally {
    restoreFetch();
    rmSync(TMP, { recursive: true, force: true });
  }
});

test('ensureAllProjectsRegistered excludes an out-of-store project instead of retrying it every cycle', async () => {
  rmSync(TMP, { recursive: true, force: true });
  const { cmdPath } = makeNativeBin('store-membership');
  const restoreFetch = mockFetch();
  const goodPath = ROOT;
  const outOfStorePath = join(ROOT, 'tools', '3DGS-to-PC');
  const calls = [];
  const logs = [];
  const membershipMessage = "MCP error -32603: watch_directory: '" + resolve(outOfStorePath) + "' belongs to store '...tools\\3DGS-to-PC\\.memdb', not the active store 'C:\\Sivants Projects\\.memdb'; start Memtrace in that repository or add it to the active workspace.";
  try {
    const opts = {
      workspacePath: ROOT,
      projectRoot: ROOT,
      log: (msg) => logs.push(msg),
      maxAttempts: 1,
      execFileSync: (exe, args) => {
        if (exe === 'where' && args[0] === 'memtrace.cmd') return `${cmdPath}\r\n`;
        return 'Usage: memtrace index [OPTIONS]\n  --exclude <PATTERN>\n';
      },
      execFileAsync: async (exe, args) => {
        calls.push(args);
        if (args.includes(resolve(outOfStorePath))) {
          const err = new Error('Command failed');
          err.stderr = membershipMessage;
          throw err;
        }
        return { stdout: '', stderr: '' };
      },
    };
    const ok = await ensureAllProjectsRegistered({ orbit: { path: goodPath }, threeDgs: { path: outOfStorePath } }, opts);
    assert.equal(ok, true);
    assert.equal(calls.length, 2, 'both projects are attempted the first time');
    assert.ok(logs.some((line) => line.includes('outside the active workspace store')));

    const diagnostics = getMemtraceRegistrationDiagnostics(ROOT, ROOT);
    assert.equal(diagnostics.excludedCount, 1);

    // A second reconciliation run must not retry the excluded project's CLI
    // registration call again.
    const callsBeforeSecondRun = calls.length;
    await ensureAllProjectsRegistered({ orbit: { path: goodPath }, threeDgs: { path: outOfStorePath } }, opts);
    const newCalls = calls.slice(callsBeforeSecondRun);
    assert.equal(newCalls.some((args) => args.includes(resolve(outOfStorePath))), false, 'the excluded project must not be re-registered');
  } finally {
    restoreFetch();
    rmSync(TMP, { recursive: true, force: true });
  }
});

test('reindexMemtraceProject clears exactly one project after the queue becomes idle', async () => {
  rmSync(TMP, { recursive: true, force: true });
  const { cmdPath } = makeNativeBin('scoped-clear-reindex');
  const restoreFetch = mockFetch();
  const calls = [];
  let idleChecks = 0;
  try {
    await reindexMemtraceProject({ slug: 'orbit', path: ROOT }, {
      workspacePath: ROOT,
      projectRoot: ROOT,
      idleGateDelayMs: 1,
      queueIdle: () => {
        idleChecks += 1;
        return idleChecks > 1 ? { idle: true } : { idle: false, runningCount: 1, reason: 'prompt queue has running rows' };
      },
      execFileSync: (exe, args) => {
        if (exe === 'where' && args[0] === 'memtrace.cmd') return `${cmdPath}\r\n`;
        return 'Usage: memtrace index [OPTIONS]\n  --exclude <PATTERN>\n';
      },
      execFileAsync: async (exe, args) => {
        calls.push({ exe, args });
        return { stdout: '', stderr: '' };
      },
    });
    assert.ok(idleChecks >= 2);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args.slice(0, 4), ['index', resolve(ROOT), '--workspace', resolve(ROOT)]);
    assert.ok(calls[0].args.includes('--clear'));
  } finally {
    restoreFetch();
    rmSync(TMP, { recursive: true, force: true });
  }
});
