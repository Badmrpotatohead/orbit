// canary-a q11067 #38 — a running row's heartbeat/progress fields (elapsed,
// updatedAt) are rewritten on every poll tick with no semantic change. That
// inflates itemVersion() far past the real wall-clock time of the eventual
// terminal event, because the server timestamps the failure at the moment it
// happened, not at the moment of the next heartbeat tick. mergeCanonical()'s
// version-regression guard then compared nextVersion < priorVersion and
// rejected the incoming terminal payload forever, leaving a live "running"
// card on screen in an already-open window even though the DB row settled to
// 'failed' minutes earlier and every other view (History, a fresh reload) was
// truthful. A row reaching a terminal status must always win over a cached
// non-terminal representation of the same renderKey, independent of version
// ordering.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const storeSource = readFileSync(path.join(root, 'src', 'modules', 'pipeline-store.js'), 'utf8');

function loadStore() {
  const context = { window: {}, console, JSON, Object, Array, Number, String, Date, Set, Map };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(storeSource, context);
  const store = context.window.OrbitPipelineStore || context.OrbitPipelineStore || context.globalThis.OrbitPipelineStore;
  assert.ok(store?.reducePipeline, 'OrbitPipelineStore.reducePipeline must load');
  return store;
}

test('a terminal transition wins even when its timestamp trails heartbeat-inflated running versions', () => {
  const store = loadStore();

  // Sixteen minutes of heartbeat ticks push updatedAt (and therefore
  // itemVersion) well past the wall-clock time the agent actually failed at.
  let state = store.reducePipeline(null, {
    type: 'POLL_SNAPSHOT',
    items: [{
      renderKey: 'queue:11067',
      queueRowId: 11067,
      status: 'running',
      description: 'Codex is working on this now',
      elapsed: 960,
      updatedAt: '2026-08-28T10:16:00.000Z',
    }],
  });

  // The server settled the row to 'failed' at 10:01 — real event time, before
  // the last heartbeat tick that landed at 10:16. This is the exact race that
  // produced the stuck card: the terminal payload's own timestamp is older
  // than the cached running item's heartbeat-inflated version.
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [{
      renderKey: 'queue:11067',
      queueRowId: 11067,
      status: 'failed',
      description: 'Codex is working on this now',
      elapsed: 960,
      updatedAt: '2026-08-28T10:01:00.000Z',
    }],
  });

  const key = state.order.find((k) => k.includes('11067'));
  assert.equal(
    state.itemsByKey[key].status,
    'failed',
    'the terminal status must win over the stale-but-higher-versioned running card',
  );
});

test('a genuinely older non-terminal resend still cannot regress an already-terminal row', () => {
  const store = loadStore();
  let state = store.reducePipeline(null, {
    type: 'POLL_SNAPSHOT',
    items: [{
      renderKey: 'queue:99',
      queueRowId: 99,
      status: 'completed',
      updatedAt: '2026-08-28T10:05:00.000Z',
    }],
  });
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [{
      renderKey: 'queue:99',
      queueRowId: 99,
      status: 'running',
      updatedAt: '2026-08-28T10:00:00.000Z',
    }],
  });
  const key = state.order.find((k) => k.includes('99'));
  assert.equal(state.itemsByKey[key].status, 'completed', 'a stale non-terminal resend must not regress a terminal row');
});
