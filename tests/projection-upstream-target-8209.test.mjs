import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { projectionUpstreamTarget } from '../src/worktree-run-integration.js';

const PROJECT_ROOT = resolve('.');
const CANONICAL_REF = 'refs/heads/main';
const TRACKING_REF = 'refs/remotes/origin/main';
const TIP = '0123456789abcdef0123456789abcdef01234567';

const upstreamProbe = {
  ok: true,
  status: 0,
  stdout: `${TRACKING_REF}\0origin\0refs/heads/main`,
  stderr: '',
};

test('projection upstream probes use the async executor and preserve every result branch', async () => {
  const scenarios = [
    {
      name: 'failed first probe',
      results: [{ ok: false, status: 128, stdout: '', stderr: 'first probe failed' }],
      expected: null,
      commands: ['for-each-ref'],
    },
    {
      name: 'missing upstream',
      results: [{ ok: true, status: 0, stdout: '', stderr: '' }],
      expected: null,
      commands: ['for-each-ref'],
    },
    {
      name: 'failed fetch',
      results: [upstreamProbe, { ok: false, status: 1, stdout: 'fetch output', stderr: 'fetch failed' }],
      expected: {
        trackingRef: TRACKING_REF,
        remote: 'origin',
        remoteRef: 'refs/heads/main',
        tipCommit: null,
        error: 'fetch failed',
      },
      commands: ['for-each-ref', 'fetch'],
    },
    {
      name: 'unresolvable refreshed tip',
      results: [upstreamProbe, { ok: true, status: 0, stdout: 'not-a-commit', stderr: '' },
        { ok: false, status: 128, stdout: '', stderr: 'bad object' }],
      expected: {
        trackingRef: TRACKING_REF,
        remote: 'origin',
        remoteRef: 'refs/heads/main',
        tipCommit: null,
        error: `cannot resolve refreshed ${TRACKING_REF}`,
      },
      commands: ['for-each-ref', 'fetch', 'rev-parse'],
    },
    {
      name: 'resolved refreshed tip',
      results: [upstreamProbe, { ok: true, status: 0, stdout: '', stderr: '' },
        { ok: true, status: 0, stdout: TIP, stderr: '' }],
      expected: {
        trackingRef: TRACKING_REF,
        remote: 'origin',
        remoteRef: 'refs/heads/main',
        tipCommit: TIP,
      },
      commands: ['for-each-ref', 'fetch', 'rev-parse'],
    },
  ];

  for (const scenario of scenarios) {
    const calls = [];
    let eventLoopTick = false;
    const runGit = () => { throw new Error(`${scenario.name}: sync Git executor was called`); };
    const runGitAsync = async (cwd, args, options) => {
      calls.push({ cwd, args, options });
      await new Promise(resolveDelay => setTimeout(resolveDelay, 15));
      return scenario.results[calls.length - 1];
    };
    const timer = setTimeout(() => { eventLoopTick = true; }, 0);
    const actual = await projectionUpstreamTarget(PROJECT_ROOT, CANONICAL_REF, runGit, runGitAsync);
    clearTimeout(timer);

    assert.deepEqual(actual, scenario.expected, scenario.name);
    assert.equal(eventLoopTick, true, `${scenario.name}: event loop must run during delayed probes`);
    assert.deepEqual(calls.map(call => call.args[0]), scenario.commands, scenario.name);
    assert.ok(calls.every(call => call.cwd === PROJECT_ROOT), scenario.name);
    assert.deepEqual(calls.map(call => call.options.timeout),
      scenario.commands.map(command => command === 'fetch' ? 120_000 : 10_000), scenario.name);
    if (scenario.commands.includes('fetch')) {
      assert.deepEqual(calls.find(call => call.args[0] === 'fetch').args,
        ['fetch', '--no-tags', 'origin', 'refs/heads/main'], scenario.name);
    }
  }
});

test('server startup projection entry supplies the worker-backed async Git executor', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  assert.match(server, /_isoProjectCompletionEntry\(\{[\s\S]*?runGitAsync:\s*runGitInWorker,[\s\S]*?\n\s*\}\);/);
  const finalizationCalls = [...server.matchAll(/_isoProjectCompletionAfterIntegration\(\{([\s\S]*?)\n\s*\}\);/g)];
  assert.equal(finalizationCalls.length, 2, 'normal and already-terminal finalization paths');
  assert.ok(finalizationCalls.every(([, body]) => /runGitAsync:\s*runGitInWorker/.test(body)));
});
