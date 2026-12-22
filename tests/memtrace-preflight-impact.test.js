import test from 'node:test';
import assert from 'node:assert/strict';
import { runPreflight } from '../src/memtrace-preflight.js';

const REPO_PATH = 'C:/proj';

function makeProxy({ symbols = [], impactByName = {}, getImpactCalls = null, whyResult = null, contractsResult = null, governanceCalls = null } = {}) {
  return {
    callTool: async (name) => {
      if (name === 'get_repos') return [{ repo_id: 'orbit', name: 'Orbit', path: REPO_PATH }];
      return null;
    },
    getReposViaHttpFallback: async () => [{ repo_id: 'orbit', name: 'Orbit', path: REPO_PATH }],
    search: async () => ({ likelyFiles: [], likelySymbols: symbols }),
    getImpact: async ({ symbol }) => {
      if (getImpactCalls) getImpactCalls.push(symbol);
      return { ok: true, data: impactByName[symbol] ?? { _note: 'Symbol not found in indexed graph.' } };
    },
    whyIsThisHere: async args => {
      governanceCalls?.push({ tool: 'why_is_this_here', ...args });
      if (whyResult instanceof Error) throw whyResult;
      return whyResult || { ok: false, error: 'not configured' };
    },
    governingContracts: async args => {
      governanceCalls?.push({ tool: 'governing_contracts', ...args });
      if (contractsResult instanceof Error) throw contractsResult;
      return contractsResult || { ok: false, error: 'not configured' };
    },
  };
}

const baseArgs = {
  log: () => {},
  projectSlug: 'orbit',
  projectDisplayName: 'Orbit',
  projectPath: REPO_PATH,
  configuredRepoId: 'orbit',
  promptContent: '## Task\nRefactor the createApp bootstrap',
};

test('Code Impact v2 enriches the result with real blast radius from /api/impact', async () => {
  const calls = [];
  const proxy = makeProxy({
    symbols: [{ file: 'src/server.js', name: 'createApp' }],
    impactByName: {
      createApp: {
        impacted: [
          { name: 'startServer', file_path: 'src/index.js' },
          { name: 'boot', file_path: 'src/boot.js' },
          { name: 'wireRoutes', file_path: 'src/index.js' },
        ],
      },
    },
    getImpactCalls: calls,
  });

  const result = await runPreflight({ ...baseArgs, proxy });

  assert.equal(result.status, 'ready');
  assert.equal(calls.includes('createApp'), true, 'impact was queried for the candidate symbol');
  assert.equal(result.blastRadius, 3, 'three distinct impacted symbols');
  assert.deepEqual(result.impactedFiles.sort(), ['src/boot.js', 'src/index.js']);
  assert.match(result.summary, /affects 3 symbol\(s\) across 2 file\(s\)/);
});

test('large blast radius escalates risk to high', async () => {
  const impacted = Array.from({ length: 25 }, (_, i) => ({ name: `sym${i}`, file_path: `src/f${i}.js` }));
  const proxy = makeProxy({
    symbols: [{ file: 'src/queue.js', name: 'enqueue' }],
    impactByName: { enqueue: { impacted } },
  });
  const result = await runPreflight({ ...baseArgs, proxy });
  assert.equal(result.blastRadius, 25);
  assert.equal(result.risk, 'high');
});

test('fail-open: pending impact keeps the find_code result and warns, no crash', async () => {
  const proxy = makeProxy({
    symbols: [{ file: 'src/server.js', name: 'createApp' }],
    impactByName: { createApp: { __pending: true } },
  });
  const result = await runPreflight({ ...baseArgs, proxy });
  assert.equal(result.status, 'ready');
  assert.equal(result.blastRadius, null, 'no blast radius when impact is still warming');
  assert.deepEqual(result.impactedFiles, []);
  assert.equal(result.warnings.some(w => /still computing/i.test(w)), true);
  // still returns the find_code symbols so the result is never worse than v1
  assert.equal(result.likelySymbols.length, 1);
});

test('symbol not found in graph yields no blast radius but a clean ready result', async () => {
  const proxy = makeProxy({
    symbols: [{ file: 'src/server.js', name: 'ghostSymbol' }],
    impactByName: {}, // falls to the default _note "not found" payload
  });
  const result = await runPreflight({ ...baseArgs, proxy });
  assert.equal(result.status, 'ready');
  assert.equal(result.blastRadius, null);
  assert.equal(result.warnings.some(w => /still computing/i.test(w)), false);
});

test('no getImpact method (older proxy) degrades to the find_code result', async () => {
  const proxy = makeProxy({ symbols: [{ file: 'src/server.js', name: 'createApp' }] });
  delete proxy.getImpact;
  const result = await runPreflight({ ...baseArgs, proxy });
  assert.equal(result.status, 'ready');
  assert.equal(result.blastRadius, null);
  assert.equal(result.likelySymbols.length, 1);
});

test('preflight adds governing decisions for top symbol ids without exceeding its call timeout', async () => {
  const calls = [];
  const proxy = makeProxy({
    symbols: [{ file: 'src/server.js', name: 'createApp', symbol_id: '42' }],
    governanceCalls: calls,
    whyResult: { ok: true, data: { result: { answer: { answer: 'proved', data: { decisions: [{ decision_id: '91', title: 'Keep startup work nonblocking' }] } } } } },
    contractsResult: { ok: true, data: { contracts: [{ decision_id: '92', guidance: 'Preserve queue-idle gating' }] } },
  });
  const result = await runPreflight({ ...baseArgs, proxy });
  assert.equal(result.status, 'ready');
  assert.deepEqual(calls.map(call => [call.tool, call.symbol_id]), [
    ['why_is_this_here', '42'],
    ['governing_contracts', '42'],
  ]);
  assert.equal(calls.every(call => call.timeoutMs <= 3_000), true);
  assert.deepEqual(result.governingDecisions.map(item => item.decision_id), ['91', '92']);
  assert.match(result.summary, /This code is governed by: Keep startup work nonblocking; Preserve queue-idle gating/);
});

test('governance lookup failures stay nonblocking and do not change readiness', async () => {
  const proxy = makeProxy({
    symbols: [{ file: 'src/server.js', name: 'createApp', symbol_id: '42' }],
    whyResult: new Error('Cortex timeout'),
    contractsResult: { ok: false, error: 'not ready' },
  });
  const result = await runPreflight({ ...baseArgs, proxy });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.governingDecisions, []);
});
