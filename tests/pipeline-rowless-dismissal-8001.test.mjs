import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  canonicalDismissKeyForHistory, canonicalDismissKeyForRow,
  resolveDismissRequest, resolveStoredDismissKey,
} from '../src/pipeline-dismissal.js';
import policy from '../src/modules/pipeline-action-policy.cjs';

const commit = '3f44711000000000000000000000000000000000';
const key = canonicalDismissKeyForHistory('tellsafe', commit);
const entry = { number: '231b', commit, status: 'partial', reportStatus: 'Partial' };
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function routeHarness() {
  let route;
  let saved = 0;
  const dismissed = new Set();
  const invalidated = [];
  const context = {
    app: { post: (path, auth, handler) => { route = handler; } },
    requireLocalhostOrToken() {},
    config: { projects: { tellsafe: { path: 'fixture' } } },
    queueGetById: () => null,
    readCompletionLogEntries: () => new Map([['231b', entry]]),
    readProjectionCacheOnly: () => ({ entries: [] }),
    resolveDismissRequest,
    evaluatePipelineAction: policy.evaluatePipelineAction,
    _pipelineDismissedIds: dismissed,
    _savePipelineDismissed: () => { saved++; },
    notifyQueueMutation: () => invalidated.push('queue'),
    _completionsResponseCache: { bump: project => invalidated.push(project) },
    log() {},
    broadcastDeployEvent() {},
  };
  const start = server.indexOf("  app.post('/api/queue/dismiss/:id'");
  const end = server.indexOf("  app.post('/api/queue/:id/confirm'", start);
  vm.runInNewContext(server.slice(start, end), context);
  function post(id) {
    let status = 200;
    let body;
    route({ params: { id } }, {
      status(code) { status = code; return this; },
      json(value) { body = value; },
    });
    return { status, body };
  }
  return { post, dismissed, invalidated, saves: () => saved };
}

test('#8001 real dismiss route persists rowless Partial dismissal without changing its evidence', () => {
  const harness = routeHarness();
  const before = structuredClone(entry);
  assert.equal(harness.post(key).status, 200);
  assert.equal(harness.dismissed.has(key), true);
  assert.deepEqual(harness.invalidated, ['queue', 'tellsafe']);
  assert.deepEqual(entry, before);
  assert.equal(harness.post(key).status, 200);
  assert.equal(harness.saves(), 1);
  const stored = JSON.parse(JSON.stringify([...harness.dismissed]));
  assert.equal(resolveStoredDismissKey(stored[0], {
    getRowById: () => null, getRowByProjectNumber: () => null,
  }), key);
});

test('#8001 unknown projects, commits and prompt-number aliases cannot dismiss history', () => {
  const harness = routeHarness();
  for (const id of ['done-other-c3f4471100000', 'done-tellsafe-caaaaaaaaaaaa',
    'done-tellsafe-231b', '231b', 'NaN']) {
    assert.equal(harness.post(id).status, 400, id);
  }
  assert.equal(harness.dismissed.size, 0);
});

test('#8001 completion projection filter respects rowless dismissal and keeps unrelated entries', () => {
  const start = server.indexOf('  function _filterDismissedCompletionEntries(');
  const end = server.indexOf('\n  // #3411', start);
  const context = {
    canonicalDismissKeyForHistory, canonicalDismissKeyForRow,
    _pipelineDismissedIds: new Set([key]),
  };
  vm.runInNewContext(server.slice(start, end), context);
  const other = { number: '232', commit: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd' };
  const result = context._filterDismissedCompletionEntries('tellsafe', [entry, other]);
  assert.equal(result.length, 1);
  assert.equal(result[0], other);
});

test('#8001 the production click handler sends the rowless identity and rolls back a rejected dismissal', async () => {
  const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function rpPipelineDismissFailed(');
  const end = source.indexOf('\nfunction rpPipelineEditPrompt(', start);
  for (const accepted of [true, false]) {
    const item = { ...entry, id: key, project: 'tellsafe', queueRowId: undefined };
    const requests = [];
    const events = [];
    const context = {
      _rpPipelineData: [item],
      _rpFindPipelineItemByQueueRowId: () => null,
      _rpFindPipelineItem: () => item,
      _rpActionPolicy: policy.evaluatePipelineAction,
      applyOptimisticAction: id => { assert.equal(id, key); return { key }; },
      _rpFetchWithOptimisticTimeout: async (url, options) => {
        requests.push(url);
        assert.equal(options.method, 'POST');
        return { ok: accepted, status: 400, json: async () => ({ error: 'Rejected fixture' }) };
      },
      _rpCompleteOptimisticAction: async () => events.push('completed'),
      _rpRollbackOptimisticAction: () => events.push('rollback'),
      _rpClearOptimisticGuard: () => events.push('guard-cleared'),
      showToast: (message, kind) => events.push(kind),
      console: { warn() {} },
    };
    vm.runInNewContext(source.slice(start, end), context);
    await context.rpPipelineDismissFailed(key);
    assert.deepEqual(requests, [`/api/queue/dismiss/${key}`]);
    assert.deepEqual(events, accepted
      ? ['completed', 'success', 'guard-cleared']
      : ['rollback', 'error', 'guard-cleared']);
  }
});
