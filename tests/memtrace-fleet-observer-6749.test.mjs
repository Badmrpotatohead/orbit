import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  fleetTouchedFromPreflight,
  fleetWorktreeId,
  isFleetObservationEnabled,
  scheduleFleetEpisode,
  scheduleFleetIntent,
} from '../src/memtrace-fleet-observer.js';
import { MemtraceProxy } from '../src/memtrace-proxy.js';
import { buildNeedsYouInventory, evaluateNeedsYouAdmission } from '../src/needs-you.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = relativePath => readFileSync(join(root, relativePath), 'utf8');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('Fleet observation defaults on only while Memtrace is healthy', () => {
  assert.equal(isFleetObservationEnabled({ settings: {}, memtraceEnabled: true, health: { ready: true } }), true);
  assert.equal(isFleetObservationEnabled({ settings: { memtraceFleetObserverEnabled: false }, memtraceEnabled: true, health: { ready: true } }), false);
  assert.equal(isFleetObservationEnabled({ settings: {}, memtraceEnabled: false, health: { ready: true } }), false);
  assert.equal(isFleetObservationEnabled({ settings: {}, memtraceEnabled: true, health: { ready: false } }), false);
});

test('a hung Fleet intent endpoint cannot delay or fail its caller', async () => {
  let observedSignal = null;
  let settled = null;
  const before = performance.now();
  const result = scheduleFleetIntent({
    enabled: true,
    repoId: 'Orbit',
    agentId: 'orbit:test:q6749',
    branch: 'master',
    worktree: 'Orbit:run-q6749',
    touched: ['src/example.js::example'],
    assignment: 'test a hung endpoint',
    timeoutMs: 35,
    callTool: (_name, _args, options) => {
      observedSignal = options.signal;
      return new Promise(() => {});
    },
    onSettled: value => { settled = value; },
  });
  const elapsed = performance.now() - before;

  assert.deepEqual(result, { scheduled: true });
  assert.ok(elapsed < 20, `detached scheduling took ${elapsed.toFixed(1)}ms`);
  await wait(75);
  assert.equal(observedSignal?.aborted, true);
  assert.equal(settled?.ok, true, 'the detached task settles without rejecting the caller');
  assert.equal(settled?.value?.timedOut, true);
});

test('a synchronously throwing Fleet endpoint is swallowed off the execution path', async () => {
  let settled = null;
  assert.doesNotThrow(() => scheduleFleetIntent({
    enabled: true,
    repoId: 'Orbit',
    agentId: 'orbit:test:q6749',
    touched: ['src/example.js::example'],
    assignment: 'throwing endpoint',
    timeoutMs: 35,
    callTool: () => { throw new Error('endpoint exploded'); },
    onSettled: value => { settled = value; },
  }));
  await wait(20);
  assert.equal(settled?.ok, true);
  assert.equal(settled?.value?.ok, false);
});

test('episode recording uses actually changed symbols and carries the worktree overlay', async () => {
  const calls = [];
  const resultPromise = new Promise(resolve => {
    const scheduled = scheduleFleetEpisode({
      enabled: true,
      repoId: 'Orbit',
      agentId: 'orbit:test:q6749',
      branch: 'master',
      worktree: 'Orbit:run-q6749',
      assignment: 'record actual edits',
      diff: 'diff --git a/src/example.js b/src/example.js\n+++ b/src/example.js\n@@ -1 +1 @@\n-old\n+new\n',
      changedPaths: ['src/example.js'],
      timeoutMs: 50,
      callTool: async (name, args) => {
        calls.push({ name, args });
        if (name === 'detect_changes') {
          return {
            changed_files: [{
              file_path: 'src/example.js',
              affected_symbols: [{ scope_path: 'Example.save', name: 'save' }],
            }],
          };
        }
        return { episode_id: 'episode-6749', conflict_class: 'B' };
      },
      onResult: resolve,
    });
    assert.deepEqual(scheduled, { scheduled: true });
  });

  const result = await resultPromise;
  assert.equal(result.conflictClass, 'B');
  assert.deepEqual(calls.map(call => call.name), ['detect_changes', 'fleet_record_episode']);
  assert.deepEqual(calls[1].args.touched, ['src/example.js::Example.save']);
  assert.equal(calls[1].args.worktree, 'Orbit:run-q6749');
  assert.equal(calls[1].args.branch, 'master');
});

test('MemtraceProxy routes Fleet observer mutations to the daemon REST surface', async () => {
  const proxy = new MemtraceProxy({ cwd: root, livenessTimeoutMs: 25 });
  proxy._probeReachable = async () => ({ healthy: true });
  const requests = [];
  proxy._fetchJson = async (pathname, options) => {
    requests.push({ pathname, options });
    return { ok: true, status: 200, data: pathname.endsWith('/intents')
      ? { intent_id: 'intent-6749' }
      : { episode_id: 'episode-6749', conflict_class: 'A' } };
  };

  const intent = await proxy.callTool('fleet_publish_intent', { repo_id: 'Orbit' }, { timeoutMs: 30 });
  const episode = await proxy.callTool('fleet_record_episode', { repo_id: 'Orbit' }, { timeoutMs: 30 });
  assert.equal(intent.intent_id, 'intent-6749');
  assert.equal(episode.episode_id, 'episode-6749');
  assert.deepEqual(requests.map(request => [request.pathname, request.options.method]), [
    ['/api/fleet/intents', 'POST'],
    ['/api/fleet/episodes', 'POST'],
  ]);
});

test('preflight symbols and overlay IDs are normalized for intent publication', () => {
  assert.deepEqual(fleetTouchedFromPreflight({
    likelySymbols: [{ file_path: 'src\\server.js', scope_path: 'createApp' }],
  }), ['src/server.js::createApp']);
  assert.equal(fleetWorktreeId('Orbit', 'C:\\repo\\.worktrees\\run-q6749'), 'Orbit:run-q6749');
});

test('Class C is admitted to Needs You while Class B remains a completion warning only', () => {
  const admitted = evaluateNeedsYouAdmission({
    policyKey: 'queue:fleet_conflict_review',
    actions: [{ type: 'reverify', queueRowId: 6749, primary: true }],
  });
  assert.equal(admitted.admitted, true);

  const row = conflictClass => ({
    id: 6749,
    project: 'orbit',
    prompt_number: '6749',
    authoritative_prompt_number: '6749',
    content: '[Orbit] Prompt #6749 — Fleet observer',
    status: 'completed',
    report_status: 'Shipped',
    metadata: JSON.stringify({
      memtraceFleet: {
        conflictClass,
        episodeId: 'episode-6749',
        conflictingAgents: ['orbit:orbit:q6750'],
        actuallyTouched: ['src/server.js::createApp'],
      },
    }),
  });
  const classC = buildNeedsYouInventory({ rows: [row('C')] }).needsYou;
  const classB = buildNeedsYouInventory({ rows: [row('B')] }).needsYou;
  assert.equal(classC.some(item => item.kind === 'fleet_conflict_review'), true);
  assert.equal(classB.some(item => item.kind === 'fleet_conflict_review'), false);
});

test('production wiring is observation-only and exposes the requested UI copy', () => {
  const observer = source('src/memtrace-fleet-observer.js');
  const spawn = source('src/spawn/spawn-claude-code.js');
  const server = source('src/server.js');
  const panel = source('src/modules/memtrace-panel.js');
  const pipeline = source('src/modules/pipeline.js');

  assert.doesNotMatch(observer, /fleet_(?:acquire|release|renew)_lease|fleet_get_escalation/);
  assert.match(spawn, /_schedulePromptFleetIntent\?\.\(\{/);
  assert.doesNotMatch(spawn, /await\s+_schedulePromptFleetIntent/);
  assert.ok(spawn.indexOf('const _blastRadiusGuard') < spawn.indexOf('_schedulePromptFleetIntent?.({'));
  assert.match(server, /_scheduleFleetEpisodeForRow\(\{[\s\S]*source: 'integration'/);
  assert.doesNotMatch(server, /await\s+_scheduleFleetEpisodeForRow/);
  assert.match(panel, /label: 'Fleet log'/);
  assert.match(panel, /desc: 'Record intents\/episodes and surface conflicts'/);
  assert.match(pipeline, /data-rp-fleet-conflict-detail/);
  assert.match(pipeline, /Integration continued; review the overlapping edits during recheck/);
});
