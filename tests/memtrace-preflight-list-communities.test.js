// tests/memtrace-preflight-list-communities.test.js
//
// Regression coverage for Step 4 list_communities unavailable guard (M9 / #3081).

import test from 'node:test';
import assert from 'node:assert/strict';
import { runPreflight } from '../src/memtrace-preflight.js';

const COMMUNITY_SKIPPED_MSG = 'Memtrace daemon does not advertise list_communities — community context skipped.';

function makeProxy({ listCommunitiesResult }) {
  return {
    callTool: async (name) => {
      if (name === 'get_repos') return [{ repo_id: 'test-repo', name: 'Test', path: '/test' }];
      if (name === 'list_communities') return listCommunitiesResult;
      return null;
    },
    // Return a digested symbol object ({ name, file }) — the shape the real
    // proxy.search() produces post-2026-06-03. A bare string is dropped by the
    // symbol loop (no file), which would trip the early "no matches" return and
    // never reach the Step 4 list_communities guard these tests cover.
    search: async () => ({ likelyFiles: [], likelySymbols: [{ name: 'testFn', file: 'src/test.js' }] }),
  };
}

test('list_communities unavailable: does not throw and populates warnings', async () => {
  const proxy = makeProxy({ listCommunitiesResult: { unavailable: true } });

  const result = await runPreflight({
    proxy,
    log: () => {},
    projectSlug: 'test-repo',
    promptContent: 'Fix the authentication handler in the server',
    totalBudgetMs: 10_000,
  });

  assert.ok(
    result.warnings.some(w => w === COMMUNITY_SKIPPED_MSG),
    `expected community-skipped warning in result.warnings, got: ${JSON.stringify(result.warnings)}`,
  );
  assert.strictEqual(result.status, 'ready');
});

test('list_communities unavailable: result.warnings is not empty (not silently swallowed)', async () => {
  const proxy = makeProxy({ listCommunitiesResult: { unavailable: true } });

  const result = await runPreflight({
    proxy,
    log: () => {},
    projectSlug: 'test-repo',
    promptContent: 'Fix the authentication handler in the server',
    totalBudgetMs: 10_000,
  });

  assert.ok(result.warnings.length > 0, 'warnings must not be empty when list_communities is unavailable');
  assert.ok(
    result.warnings.includes(COMMUNITY_SKIPPED_MSG),
    'the community-skipped message must appear in warnings',
  );
});

test('list_communities throws: logs error and pushes warning (no silent catch)', async () => {
  const logs = [];
  const proxy = {
    callTool: async (name) => {
      if (name === 'get_repos') return [{ repo_id: 'test-repo', name: 'Test', path: '/test' }];
      if (name === 'list_communities') throw new Error('daemon tool not found');
      return null;
    },
    search: async () => ({ likelyFiles: [], likelySymbols: [{ name: 'testFn', file: 'src/test.js' }] }),
  };

  const result = await runPreflight({
    proxy,
    log: (msg) => logs.push(msg),
    projectSlug: 'test-repo',
    promptContent: 'Fix the authentication handler in the server',
    totalBudgetMs: 10_000,
  });

  assert.ok(
    logs.some(l => l.includes('list_communities failed')),
    `expected log entry for list_communities failure, got: ${JSON.stringify(logs)}`,
  );
  assert.ok(
    result.warnings.some(w => w === COMMUNITY_SKIPPED_MSG),
    `expected community-skipped warning in result.warnings on throw, got: ${JSON.stringify(result.warnings)}`,
  );
  assert.strictEqual(result.status, 'ready');
});

test('get_repos unavailable: uses HTTP repo fallback before returning unavailable', async () => {
  const proxy = {
    callTool: async (name) => {
      if (name === 'get_repos') return { unavailable: true };
      if (name === 'list_communities') return [];
      return null;
    },
    getReposViaHttpFallback: async () => [{ repo_id: 'test-repo', name: 'Test', path: '/test' }],
    search: async () => ({ likelyFiles: [], likelySymbols: ['testFn'] }),
  };

  const result = await runPreflight({
    proxy,
    log: () => {},
    projectSlug: 'test-repo',
    promptContent: 'Fix the authentication handler in the server',
    totalBudgetMs: 10_000,
  });

  assert.strictEqual(result.status, 'ready');
  assert.strictEqual(result.repoId, 'test-repo');
});
