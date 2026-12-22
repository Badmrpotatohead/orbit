import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

import {
  __handleRemoteBuildMessageForTests,
  fetchRemoteHistory,
} from '../src/modules/remote-build-client.js';
import { __setPromptNumberBlockRelayTestHooks } from '../src/relay-client.js';

const repoRoot = resolve(import.meta.dirname, '..');

function source(path) {
  return readFileSync(resolve(repoRoot, path), 'utf8');
}

function extractFunction(sourceText, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(sourceText);
  assert.ok(match, `missing ${name}`);
  const start = match.index;
  const open = sourceText.indexOf('{', sourceText.indexOf(')', start));
  let depth = 0;
  for (let index = open; index < sourceText.length; index += 1) {
    if (sourceText[index] === '{') depth += 1;
    if (sourceText[index] === '}') {
      depth -= 1;
      if (depth === 0) return sourceText.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

test('remote history settles only for the requested node and preserves the project', async () => {
  const sent = [];
  __setPromptNumberBlockRelayTestHooks({
    currentNodeId: 'requester-node-id',
    nodes: [{ nodeId: 'mac-node-id', nodeLabel: 'Mac', online: true }],
    send: message => { sent.push(message); return true; },
  });
  try {
    const pending = fetchRemoteHistory('mac-node-id', 'orbit');
    await new Promise(resolveNext => setImmediate(resolveNext));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'build:history:request');
    assert.equal(sent[0].target, 'mac-node-id');
    assert.equal(sent[0].project, 'orbit');

    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    __handleRemoteBuildMessageForTests('build:history:response', {
      requestId: sent[0].requestId,
      targetNodeId: 'different-node-id',
      project: 'wrong-project',
      builds: [],
    });
    await Promise.resolve();
    assert.equal(settled, false, 'a response from another node must not consume the request');

    __handleRemoteBuildMessageForTests('build:history:response', {
      requestId: sent[0].requestId,
      targetNodeId: 'mac-node-id',
      project: 'orbit',
      builds: [{ id: 'build-1', status: 'success' }],
    });
    const result = await pending;
    assert.equal(result.node.nodeId, 'mac-node-id');
    assert.equal(result.project, 'orbit');
    assert.equal(result.builds[0].sourceNodeId, 'mac-node-id');
  } finally {
    __setPromptNumberBlockRelayTestHooks(null);
  }
});

test('offline remote history keeps the existing fast-fail message', async () => {
  let sends = 0;
  __setPromptNumberBlockRelayTestHooks({
    currentNodeId: 'requester-node-id',
    nodes: [{ nodeId: 'mac-node-id', nodeLabel: 'Mac', online: false }],
    send: () => { sends += 1; return true; },
  });
  try {
    await assert.rejects(
      fetchRemoteHistory('mac-node-id', 'orbit'),
      error => error?.message === 'That build machine is not connected right now.',
    );
    assert.equal(sends, 0);
  } finally {
    __setPromptNumberBlockRelayTestHooks(null);
  }
});

function remoteTailHarness() {
  const writes = [];
  let callbacks;
  const context = {
    remoteBuildTails: new Map(),
    remoteBuildKey: (node, build) => `${node}:${build}`,
    clipRemoteTail: text => text,
    armRemoteBuildSilenceSettlement() {},
    clearRemoteBuildSettlement() {},
    scheduleRemoteBuildCleanup(record) { record.cleanupTimer = 1; },
    scheduleRemoteBuildSettlement() {},
    clearTimeout() {},
    releaseMobileAction() {},
    getDb: () => ({}),
    updateReleaseIntent: (_db, id, patch) => writes.push({ id, ...patch }),
    subscribeBuild: (_node, _build, handlers) => { callbacks = handlers; return { unsubscribe() {} }; },
    resolveRemoteTerminalCompletion: complete => ({
      buildStatus: complete.status, intentState: complete.status, errorText: complete.error || null,
    }),
    console: { info() {} },
  };
  const release = source('src/routes/release.js');
  const runtime = vm.runInNewContext([
    ...['buildRemoteStatus', 'remoteRecordBuildIds', 'addRemoteBuildIdentity',
      'finalizeRemoteBuildRecord', 'ensureRemoteBuildTail'].map(name => extractFunction(release, name)),
    '({ ensureRemoteBuildTail });',
  ].join('\n'), context);
  const record = runtime.ensureRemoteBuildTail('mac', 'build-1', { project: 'orbit', intentId: 'intent-1' });
  return { record, runtime, writes, handlers: () => callbacks };
}

test('late replay and history seeds never resurrect a failed remote build', () => {
  const { record, runtime, writes, handlers } = remoteTailHarness();
  handlers().onComplete({ status: 'failed', error: 'release gate failed' });
  const count = writes.length;
  for (let replay = 0; replay < 3; replay++) {
    handlers().onChunk({ data: 'trailing test output\n' });
    handlers().onError(new Error('buffer_expired'));
    runtime.ensureRemoteBuildTail('mac', 'build-1', { status: 'running', live: { running: true } });
    assert.equal(record.status.status, 'failed');
    assert.equal(record.status.live.running, false);
    assert.equal(writes.length, count);
  }
});

test('an authoritative completion replaces an unresolved transport verdict', () => {
  const { record, writes, handlers } = remoteTailHarness();
  record.terminal = true;
  record.status = { status: 'unresolved', live: { running: false } };
  record.cleanupTimer = 1;
  handlers().onChunk({ data: 'late log\n' });
  assert.equal(record.status.status, 'unresolved');
  assert.equal(writes.length, 0);
  handlers().onComplete({ id: 'legacy-id', self_build_id: 'build-1', status: 'failed' });
  assert.equal(record.status.status, 'failed');
  assert.equal(writes.at(-1).state, 'failed');
  assert.equal(writes.at(-1).buildId, 'build-1');
});

function remoteSettlementHarness(historyResults, initialIntentState = 'running') {
  const timers = [];
  const writes = [];
  const intents = new Map([['intent-1', { id: 'intent-1', state: initialIntentState, project: 'orbit', target: 'mac', assigned_node_id: 'mac', build_id: 'build-1', tag: 'v1.2.3' }]]);
  const remoteBuildTails = new Map();
  const context = {
    REMOTE_BUILD_HISTORY_RETRY_DELAYS_MS: [0, 5_000, 15_000, 30_000],
    remoteBuildTails,
    remoteBuildKey: (node, build) => `${node}:${build}`,
    buildRemoteStatus: (nodeId, buildId, patch = {}) => ({ id: buildId, status: 'running', source: 'remote', sourceNodeId: nodeId, ...patch }),
    fetchRemoteHistory: async () => {
      const result = historyResults.shift();
      if (result instanceof Error) throw result;
      return result;
    },
    getDb: () => ({}),
    getReleaseIntent: (_db, id) => intents.get(id) || null,
    updateReleaseIntent: (_db, id, patch) => {
      const intent = { ...intents.get(id), ...patch };
      intents.set(id, intent);
      writes.push({ id, ...patch });
      return { ok: true, intent };
    },
    resolveRemoteTerminalCompletion: complete => ({
      buildStatus: complete.status,
      intentState: complete.status,
      errorText: complete.status === 'succeeded' ? null : complete.error || null,
    }),
    scheduleRemoteBuildCleanup(record) { record.cleanupTimer = { unref() {} }; },
    releaseMobileAction() {},
    clearTimeout(timer) { if (timer) timer.cancelled = true; },
    setTimeout(callback, delay) {
      const timer = { callback, delay, cancelled: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    console: { info() {}, warn() {} },
  };
  const release = source('src/routes/release.js');
  const runtime = vm.runInNewContext([
    ...['remoteRecordBuildIds', 'addRemoteBuildIdentity', 'clearRemoteBuildSettlement',
      'remoteIntentTerminalCompletion', 'remoteHistoryTerminalRow', 'remoteHistoryRunningRow',
      'resumeRemoteBuildRecord', 'reconcileRemoteBuildHistoryRecord', 'finalizeRemoteBuildRecord', 'markRemoteBuildUnresolved',
      'scheduleRemoteBuildSettlement', 'remoteHistoryIntentMatches', 'localIntentTerminalState',
      'reconcileRemoteHistoryIntent'].map(name => extractFunction(release, name)),
    '({ scheduleRemoteBuildSettlement, finalizeRemoteBuildRecord, reconcileRemoteBuildHistoryRecord, remoteHistoryTerminalRow, reconcileRemoteHistoryIntent });',
  ].join('\n'), context);
  const record = {
    nodeId: 'mac', buildId: 'build-1', project: 'orbit', intentId: 'intent-1', tail: '',
    terminal: false, status: { status: 'settling', live: { running: false } },
    settlementAttempts: 0, settlementTimer: null, silenceTimer: null, cleanupTimer: null,
    buildIds: new Set(['build-1']),
  };
  remoteBuildTails.set('mac:build-1', record);
  async function runNextTimer() {
    const timer = timers.shift();
    assert.ok(timer, 'expected a scheduled history check');
    await timer.callback();
  }
  return { record, runtime, timers, writes, intents, remoteBuildTails, runNextTimer };
}

test('four history checks that find the build running keep it live until a later terminal history row', async () => {
  const running = { id: 'build-1', target: 'mac', status: 'running', live: { running: true } };
  const terminal = { id: 'build-1', target: 'mac', status: 'succeeded' };
  const harness = remoteSettlementHarness(
    [running, running, running, running, terminal].map(build => ({ builds: [build] })),
  );

  harness.runtime.scheduleRemoteBuildSettlement(harness.record, new Error('stream silent'));
  for (let attempt = 0; attempt < 4; attempt += 1) await harness.runNextTimer();
  assert.equal(harness.record.terminal, false);
  assert.equal(harness.record.status.status, 'running');
  assert.equal(harness.record.status.live.running, true);
  assert.equal(harness.timers.length, 0, 'running history exhausts the existing retry batch without another poll');

  const terminalRow = harness.runtime.remoteHistoryTerminalRow(harness.record, [{ ...terminal }]);
  assert.ok(terminalRow, 'the next refreshed history response contains the terminal row');
  harness.runtime.reconcileRemoteBuildHistoryRecord(harness.record, [terminalRow], { source: 'history' });
  assert.equal(harness.record.status.status, 'succeeded');
  assert.equal(harness.intents.get('intent-1').state, 'succeeded');
});

test('a terminal history row replaces an unresolved remote record and its intent', () => {
  const row = { id: 'build-1', target: 'mac', status: 'succeeded' };
  const harness = remoteSettlementHarness([], 'unresolved');
  harness.record.terminal = true;
  harness.record.status = { status: 'unresolved', live: { running: false } };
  harness.runtime.reconcileRemoteBuildHistoryRecord(harness.record, [row], { source: 'history' });

  assert.equal(harness.record.status.status, 'succeeded');
  assert.equal(harness.intents.get('intent-1').state, 'succeeded');
  assert.equal(row.status, 'succeeded', 'the Dispatch history row retains its terminal status');

  const durableOnly = remoteSettlementHarness([], 'unresolved');
  durableOnly.remoteBuildTails.delete('mac:build-1');
  assert.equal(durableOnly.runtime.reconcileRemoteHistoryIntent(
    durableOnly.intents.get('intent-1'), row, 'mac', 'orbit',
  ), true);
  assert.equal(durableOnly.intents.get('intent-1').state, 'succeeded', 'history repairs the durable intent after tail cleanup');
});

test('history misses and offline nodes still settle unresolved', async () => {
  const absent = remoteSettlementHarness(Array.from({ length: 4 }, () => ({ builds: [] })));
  absent.runtime.scheduleRemoteBuildSettlement(absent.record, new Error('stream silent'));
  for (let attempt = 0; attempt < 4; attempt += 1) await absent.runNextTimer();
  assert.equal(absent.record.status.status, 'unresolved', 'a node that never lists the build remains unresolved');

  const offline = Object.assign(new Error('That build machine is not connected right now.'), { code: 'node_offline' });
  const harness = remoteSettlementHarness([offline, offline, offline, offline]);
  harness.runtime.scheduleRemoteBuildSettlement(harness.record, offline);
  for (let attempt = 0; attempt < 4; attempt += 1) await harness.runNextTimer();

  assert.equal(harness.record.status.status, 'unresolved');
  assert.equal(harness.record.terminal, true);
  assert.equal(harness.intents.get('intent-1').state, 'unresolved');
});

test('pre-packaging remote failures reconcile by exact node and build identity without a version', () => {
  const matches = vm.runInNewContext(
    `(${extractFunction(source('src/routes/release.js'), 'remoteHistoryIntentMatches')})`,
  );
  const row = { id: '1791679425952938', self_build_id: '9accd541-cef7-4b1d-8d1f-00c91684967b',
    target: 'mac', version: null, status: 'failed' };
  const intent = { project: 'orbit', target: 'mac', assigned_node_id: 'mac-node',
    tag: 'v2.163.65', build_id: row.self_build_id };
  assert.equal(matches(intent, row, 'mac-node', 'orbit'), true);
  assert.equal(matches({ ...intent, build_id: row.id }, row, 'mac-node', 'orbit'), true);
  assert.equal(matches({ ...intent, build_id: 'other-build' }, row, 'mac-node', 'orbit'), false);
  assert.equal(matches(intent, row, 'other-node', 'orbit'), false);
  assert.equal(matches(intent, row, 'mac-node', 'other-project'), false);
  assert.equal(matches({ ...intent, target: 'win' }, row, 'mac-node', 'orbit'), false);
  assert.equal(matches(intent, { ...row, version: '2.163.64' }, 'mac-node', 'orbit'), false);
});

test('history responder returns a correlated failure instead of leaving the requester waiting', async () => {
  const server = source('src/server.js');
  const sent = [];
  const logs = [];
  const context = {
    log: message => logs.push(message),
    sendRelayMessage: message => { sent.push(message); return true; },
    _localRelayBuildNodeId: () => 'mac-node-id',
    listReleaseBuilds: () => { throw new Error('database unavailable'); },
    getDb: () => ({}),
  };
  const code = [
    extractFunction(server, '_sendBuildMessage'),
    extractFunction(server, '_relayBuildReplyTarget'),
    extractFunction(server, '_handleRelayBuildHistoryRequest'),
    '({ _handleRelayBuildHistoryRequest });',
  ].join('\n');
  const { _handleRelayBuildHistoryRequest } = vm.runInNewContext(code, context);

  await _handleRelayBuildHistoryRequest({
    requestId: 'history-request-1',
    sourceNodeId: 'requester-node-id',
    project: 'orbit',
  });
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0])), {
    target: 'requester-node-id',
    targetNode: 'requester-node-id',
    type: 'build:history:response',
    requestId: 'history-request-1',
    targetNodeId: 'mac-node-id',
    project: 'orbit',
    builds: [],
    errorCode: 'history_failed',
    error: 'The build machine could not load build history.',
  });
  assert.match(logs[0], /build:history:request failed project=orbit requestId=history-request-1/);
});

test('Dispatch renders its shell before starting independent remote history loads', () => {
  const dashboard = source('src/dashboard.html');
  assert.match(dashboard, /data-pb-remote-history-pending/);
  assert.match(dashboard, /local lanes and cached history remain available/);
  assert.match(dashboard, /Remote history is deliberately absent from this join/);
  assert.doesNotMatch(dashboard, /const \[localData, versionData, intentsData, legacyResult, \.\.\.remoteResults\]/);

  const helperStart = dashboard.indexOf('function _pbRemoteHistoryTargets');
  const helperEnd = dashboard.indexOf('function _pbRenderLane', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  assert.doesNotThrow(() => new Function(dashboard.slice(helperStart, helperEnd)));

  const loadStart = dashboard.indexOf('async function _pbLoadBuilds');
  const finishAt = dashboard.indexOf('_pbFinishBuildsLoad(cKey, slug, el, seq)', loadStart);
  const startAt = dashboard.indexOf('_pbStartRemoteHistoryLoads(cKey, slug, el, seq, remoteHistoryGroups);', loadStart);
  assert.ok(finishAt >= 0 && startAt > finishAt, 'remote history must start after the first local render path');
});

test('#7560 retryable stream settlement re-resolves history, falls back to a terminal intent, and never leaves replayUnavailable running', () => {
  const release = source('src/routes/release.js');
  assert.match(release, /function scheduleRemoteBuildSettlement/);
  assert.match(release, /const result = await fetchRemoteHistory\(record\.nodeId, record\.project\)/);
  assert.match(release, /function reconcileRemoteBuildHistoryRecord/);
  assert.match(release, /finalizeRemoteBuildRecord\(record, terminal, \{ source \}\)/);
  assert.match(release, /const historyState = reconcileRemoteBuildHistoryRecord\(record, result\?\.builds, \{ source: 'history' \}\)/);
  assert.match(release, /finalizeRemoteBuildRecord\(record, intentTerminal, \{ source: 'intent' \}\)/);
  assert.match(release, /status: 'unresolved'/);
  assert.match(release, /status: 'settling',[\s\S]*live: \{ running: false \}/);
});

test('#7560 a relay send failure is not misreported as an offline build machine', async () => {
  __setPromptNumberBlockRelayTestHooks({
    currentNodeId: 'requester-node-id',
    nodes: [{ nodeId: 'mac-node-id', nodeLabel: 'Mac', online: true }],
    send: () => false,
  });
  try {
    await assert.rejects(fetchRemoteHistory('mac-node-id', 'orbit'), error => (
      error?.code === 'relay_send_failed' && /could not send the build-history request/i.test(error.message)
    ));
  } finally {
    __setPromptNumberBlockRelayTestHooks(null);
  }
});
