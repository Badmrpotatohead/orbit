import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createNodeGitInfoCache,
  createRosterPrefetcher,
  prefetchTargetsFromRoster,
} from '../src/node-gitinfo-cache.js';

const repoRoot = resolve(import.meta.dirname, '..');
const info = slug => ({ slug, gitRemote: `https://example.test/${slug}.git`, gitBranch: 'main', dirty: false, exists: true });

function harness({ fail = false } = {}) {
  let t = 1_000_000;
  const calls = [];
  const cache = createNodeGitInfoCache({
    now: () => t,
    freshMs: 60_000,
    maxAgeMs: 600_000,
    request: async (node, slugs) => {
      calls.push({ node, slugs: [...slugs] });
      if (fail) return { failed: true, reason: 'timed out waiting for node', results: [] };
      return { failed: false, results: slugs.map(info) };
    },
  });
  return { cache, calls, advance: ms => { t += ms; } };
}

test('first request goes to the node and is cached', async () => {
  const h = harness();
  const first = await h.cache.get('Mac', ['a', 'b']);
  assert.equal(first.cached, false);
  assert.deepEqual(first.results.map(r => r.slug), ['a', 'b']);
  const second = await h.cache.get('mac', ['b', 'a']);
  assert.equal(second.cached, true, 'node names match case-insensitively');
  assert.deepEqual(second.results.map(r => r.slug), ['b', 'a']);
  assert.equal(h.calls.length, 1);
});

test('a stale answer is served at once and refreshed behind it', async () => {
  const h = harness();
  await h.cache.get('Mac', ['a']);
  h.advance(90_000);
  const stale = await h.cache.get('Mac', ['a']);
  assert.equal(stale.cached, true);
  assert.equal(stale.ageMs, 90_000);
  await new Promise(r => setImmediate(r));
  assert.equal(h.calls.length, 2, 'background refresh ran');
});

test('answers past the max age are never served', async () => {
  const h = harness();
  await h.cache.get('Mac', ['a']);
  h.advance(700_000);
  const res = await h.cache.get('Mac', ['a']);
  assert.equal(res.cached, false);
  assert.equal(h.calls.length, 2);
});

test('a slug missing from the cache forces a live request', async () => {
  const h = harness();
  await h.cache.get('Mac', ['a']);
  const res = await h.cache.get('Mac', ['a', 'b']);
  assert.equal(res.cached, false);
  assert.deepEqual(h.calls[1].slugs.sort(), ['a', 'b']);
});

test('fresh=true always asks the node', async () => {
  const h = harness();
  await h.cache.get('Mac', ['a']);
  const res = await h.cache.get('Mac', ['a'], { fresh: true });
  assert.equal(res.cached, false);
  assert.equal(h.calls.length, 2);
});

test('concurrent requests for the same node share one round trip', async () => {
  const h = harness();
  const [x, y] = await Promise.all([h.cache.get('Mac', ['a', 'b']), h.cache.get('Mac', ['a'])]);
  assert.equal(h.calls.length, 1);
  assert.equal(x.results.length, 2);
  assert.deepEqual(y.results.map(r => r.slug), ['a']);
});

test('a failed node is reported, not cached', async () => {
  const h = harness({ fail: true });
  const res = await h.cache.get('Mac', ['a']);
  assert.equal(res.failed, true);
  assert.match(res.reason, /timed out/);
  assert.equal(h.cache._entries.size, 0);
});

test('prefetch only asks for slugs that are missing or stale', async () => {
  const h = harness();
  await h.cache.get('Mac', ['a']);
  await h.cache.prefetch('Mac', ['a', 'b']);
  assert.deepEqual(h.calls[1].slugs, ['b']);
  assert.equal(await h.cache.prefetch('Mac', ['a', 'b']), null, 'nothing left to warm');
});

test('roster targets skip this machine, offline nodes and empty nodes', () => {
  const targets = prefetchTargetsFromRoster([
    { nodeId: 'self', nodeName: 'Me', online: true, projects: [{ slug: 'x' }] },
    { nodeId: 'mac', nodeName: 'Mac', online: true, projects: [{ slug: 'a' }, { slug: 'b' }] },
    { nodeId: 'off', nodeName: 'Laptop', online: false, projects: [{ slug: 'c' }] },
    { nodeId: 'empty', nodeName: 'Empty', online: true, projects: [] },
  ], { selfNodeId: 'SELF' });
  assert.deepEqual(targets, [{ nodeName: 'Mac', slugs: ['a', 'b'] }]);
});

test('roster prefetcher warms each peer and stops when the relay is down', async () => {
  const h = harness();
  let connected = true;
  const prefetcher = createRosterPrefetcher({
    cache: h.cache,
    getRoster: () => [
      { nodeId: 'mac', nodeName: 'Mac', online: true, projects: [{ slug: 'a' }] },
      { nodeId: 'pc', nodeName: 'PC', online: true, projects: [{ slug: 'b' }] },
    ],
    isConnected: () => connected,
  });
  await prefetcher.runOnce();
  assert.deepEqual(h.calls.map(c => c.node), ['Mac', 'PC']);
  connected = false;
  h.advance(120_000);
  await prefetcher.runOnce();
  assert.equal(h.calls.length, 2);
});

test('server git-info route answers from the cache and the roster warms it', () => {
  const server = readFileSync(resolve(repoRoot, 'src/server.js'), 'utf8');
  assert.match(server, /_nodeGitInfoCache\.get\(nodeName, slugs, \{ fresh \}\)/);
  assert.match(server, /onNodesUpdate: \(nodes\) => \{[\s\S]{0,200}_nodeGitInfoPrefetcher\.schedule\(\)/);
});

test('git-info responder needs at most two git steps per project', () => {
  const relay = readFileSync(resolve(repoRoot, 'src/relay-client.js'), 'utf8');
  assert.match(relay, /'rev-parse', '--is-inside-work-tree', '--abbrev-ref', 'HEAD'/);
  assert.match(relay, /'--no-optional-locks', 'status', '--porcelain'/);
  assert.match(relay, /const concurrency = 8;/);
});
