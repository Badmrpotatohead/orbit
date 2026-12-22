import test from 'node:test';
import assert from 'node:assert/strict';

import { MemtraceProxy } from '../src/memtrace-proxy.js';
import { resolvePreflightTimeoutMs, runPreflightWithTimeout } from '../src/memtrace-preflight.js';

const PROJECT_PATH = process.cwd();

const baseArgs = {
  projectSlug: 'orbit',
  projectDisplayName: 'Orbit',
  projectPath: PROJECT_PATH,
  configuredRepoId: 'orbit',
  promptContent: '## Task\nAnalyze the preflight timeout path',
};

test('preflight uses a 30s budget for slow success while direct proxy.search stays at 5s', async () => {
  const directProxy = new MemtraceProxy({ requestTimeoutMs: 5_000 });
  directProxy._ready = true;
  directProxy._initializationState = 'ready';
  let directTimeoutMs = null;
  directProxy._fetchJson = async (_pathname, { timeoutMs }) => {
    directTimeoutMs = timeoutMs;
    return { ok: true, status: 200, data: { results: [] } };
  };
  await directProxy.search({ query: 'direct proxy search', repo_id: 'orbit' });
  assert.equal(directTimeoutMs, 5_000);

  const observedTimeouts = [];
  const logs = [];
  const proxy = {
    callTool: async (name) => {
      if (name === 'get_repos') return [{ repo_id: 'orbit', name: 'Orbit', path: PROJECT_PATH }];
      return [];
    },
    search: async ({ timeoutMs }) => {
      observedTimeouts.push(timeoutMs);
      await new Promise(resolve => setTimeout(resolve, 10));
      return {
        likelyFiles: ['src/memtrace-preflight.js'],
        likelySymbols: [{ file: 'src/memtrace-preflight.js', name: 'runPreflight' }],
      };
    },
  };

  const result = await runPreflightWithTimeout({
    ...baseArgs,
    proxy,
    settings: { memtracePreflightTimeoutMs: 30_000 },
    slowOkThresholdMs: 5,
    log: message => logs.push(message),
  });

  assert.equal(result.status, 'ready');
  assert.equal(result.likelyFiles.length, 1);
  assert.equal(observedTimeouts.length, 1);
  assert.ok(observedTimeouts[0] > 5_000 && observedTimeouts[0] <= 30_000);
  assert.match(logs.join('\n'), /\[memtrace-preflight\] slow-ok /);
});

test('preflight timeout accepts settings, env, and legacy test override without changing proxy defaults', () => {
  const original = process.env.ORBIT_MEMTRACE_PREFLIGHT_TIMEOUT_MS;
  try {
    delete process.env.ORBIT_MEMTRACE_PREFLIGHT_TIMEOUT_MS;
    assert.equal(resolvePreflightTimeoutMs({ settings: { memtracePreflightTimeoutMs: 12_345 } }), 12_345);
    process.env.ORBIT_MEMTRACE_PREFLIGHT_TIMEOUT_MS = '23456';
    assert.equal(resolvePreflightTimeoutMs({}), 23_456);
    assert.equal(resolvePreflightTimeoutMs({ totalBudgetMs: 123 }), 23_456);
  } finally {
    if (original === undefined) delete process.env.ORBIT_MEMTRACE_PREFLIGHT_TIMEOUT_MS;
    else process.env.ORBIT_MEMTRACE_PREFLIGHT_TIMEOUT_MS = original;
  }
  try {
    delete process.env.ORBIT_MEMTRACE_PREFLIGHT_TIMEOUT_MS;
    assert.equal(resolvePreflightTimeoutMs({ totalBudgetMs: 123 }), 123);
    assert.equal(resolvePreflightTimeoutMs({}), 30_000);
  } finally {
    if (original === undefined) delete process.env.ORBIT_MEMTRACE_PREFLIGHT_TIMEOUT_MS;
    else process.env.ORBIT_MEMTRACE_PREFLIGHT_TIMEOUT_MS = original;
  }
});

test('preflight timeout fails open with an honest busy-indexing warning', async () => {
  const result = await runPreflightWithTimeout({
    ...baseArgs,
    preflightTimeoutMs: 5,
    proxy: { callTool: () => new Promise(() => {}) },
  });

  assert.equal(result.status, 'unavailable');
  assert.deepEqual(result.warnings, ['Memtrace answered too slowly (busy indexing) — analysis skipped.']);
});
