// A feed-filter switch (All / Active / Errors) made while four or more prompts
// await approval used to stay unapplied: the footer showed the new tab, but the
// list kept the old cards behind "Refresh (N)" until the operator pressed
// Refresh (observed 2026-11-04, ~30s on the Errors tab).
//
// The switch exits the sticky freeze and queues one unscoped bounded reconcile
// plan. Two things then dropped that plan's work:
//   1. The next poll's store dispatch queues a plan scoped to the rows it
//      changed. Superseding (or coalescing into) the switch's plan narrowed it,
//      because an empty scope means "everything" and the merge treated it as
//      "nothing yet". The other sections were never re-filtered.
//   2. The same poll re-engages the freeze, which moves the plan's interaction
//      fence. The plan is cancelled and "recovered" by a data refresh that only
//      renders when the payload changed, and frozen polls never reconcile, so
//      nothing ever re-ran it.
// These tests drive the real authority and the real recovery function.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src', 'modules', 'pipeline.js'), 'utf8');

function loadAuthority() {
  const module = { exports: {} };
  const sandbox = {
    module, exports: module.exports, console, Map, Set, WeakRef, Object, Array, Number, String,
    Math, Date, TypeError, RangeError, Error, JSON, performance: { now: () => 0 },
  };
  sandbox.globalThis = sandbox;
  const file = path.join('src', 'modules', 'renderer-performance-recovery.js');
  vm.runInNewContext(readFileSync(path.join(root, file), 'utf8'), sandbox, { filename: file });
  return module.exports.createPipelineReconcileAuthority({ now: () => 0 });
}

function extractPipelineFunction(name) {
  const match = new RegExp(`\\nfunction\\s+${name}\\s*\\(`).exec(pipelineSource);
  assert.ok(match, `${name} must exist`);
  const open = pipelineSource.indexOf('{', pipelineSource.indexOf(')', match.index));
  let depth = 1;
  let cursor = open + 1;
  let quote = null;
  let escaped = false;
  while (cursor < pipelineSource.length && depth > 0) {
    const char = pipelineSource[cursor++];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
  }
  return pipelineSource.slice(match.index + 1, cursor);
}

const scope = (set) => Array.from(set).sort();

test('a scoped request coalesced into an unscoped plan keeps the plan unscoped', () => {
  const authority = loadAuthority();
  const { plan } = authority.admit({ storeRevision: 10, overlayRevision: 0 });
  const coalesced = authority.admit({ storeRevision: 10, overlayRevision: 0, sections: ['history'], affectedKeys: ['a'] });
  assert.equal(coalesced.action, 'coalesced');
  assert.deepEqual(scope(plan.sections), [], 'all sections stay owed');
  assert.deepEqual(scope(plan.affectedKeys), [], 'all keys stay owed');
});

test('an unscoped request coalesced into a scoped plan widens it to everything', () => {
  const authority = loadAuthority();
  const { plan } = authority.admit({ storeRevision: 10, overlayRevision: 0, sections: ['running'], affectedKeys: ['a'] });
  authority.admit({ storeRevision: 10, overlayRevision: 0 });
  assert.deepEqual(scope(plan.sections), []);
  assert.deepEqual(scope(plan.affectedKeys), []);
});

test('a superseding scoped poll plan inherits the unscoped filter-switch plan it replaces', () => {
  const authority = loadAuthority();
  const filterSwitch = authority.admit({ storeRevision: 10, overlayRevision: 0, interactionFence: 'freeze:false' });
  const poll = authority.admit({
    storeRevision: 11, overlayRevision: 0, sections: ['running'], affectedKeys: ['queue:13132'], interactionFence: 'freeze:false',
  });
  assert.equal(poll.action, 'superseded');
  assert.equal(filterSwitch.plan.signal.aborted, true);
  assert.deepEqual(scope(poll.plan.sections), [], 'the switch still owes every section');
  assert.deepEqual(scope(poll.plan.affectedKeys), []);
});

test('superseding one scoped plan with another unions their scopes', () => {
  const authority = loadAuthority();
  authority.admit({ storeRevision: 10, overlayRevision: 0, sections: ['launchpad'], affectedKeys: ['a'] });
  const next = authority.admit({ storeRevision: 11, overlayRevision: 0, sections: ['running'], affectedKeys: ['b'] });
  assert.deepEqual(scope(next.plan.sections), ['launchpad', 'running']);
  assert.deepEqual(scope(next.plan.affectedKeys), ['a', 'b']);
});

function loadRecovery() {
  const calls = { replans: [], refreshes: [] };
  const microtasks = [];
  const context = vm.createContext({
    Array,
    queueMicrotask: (fn) => microtasks.push(fn),
    _rpPipelineLastBoundedRecoveryGeneration: null,
    _rpPipelinePerfIncrement: () => {},
    _rpPipelineQueueBoundedReconcile: (options) => calls.replans.push(options),
    rpPipelineRefresh: (options) => calls.refreshes.push(options),
  });
  vm.runInContext(extractPipelineFunction('_rpPipelineRequestBoundedRecoverySnapshot'), context);
  const request = (plan, reason) => {
    const result = context._rpPipelineRequestBoundedRecoverySnapshot(plan, reason);
    while (microtasks.length) microtasks.shift()();
    return result;
  };
  return { calls, request };
}

test('a plan cancelled because the freeze re-engaged is re-planned, not refetched', () => {
  const authority = loadAuthority();
  const { plan } = authority.admit({ storeRevision: 11, overlayRevision: 0, interactionFence: 'freeze:false' });
  plan.options = { reason: 'filter-change', interactionRelease: true };
  assert.equal(authority.validate(plan, { storeRevision: 11, overlayRevision: 0, interactionFence: 'freeze:true' }).reason, 'interaction-fence');

  const { calls, request } = loadRecovery();
  assert.equal(request({ ...plan, generation: '11:0' }, 'interaction-fence'), true);
  assert.equal(calls.refreshes.length, 0, 'a dirty-hash-gated refresh cannot recover an unchanged payload');
  assert.equal(calls.replans.length, 1);
  assert.equal(calls.replans[0].force, true, 'force past the committed-generation short-circuit');
  assert.deepEqual(calls.replans[0].sections, [], 'the full filter-switch scope is re-planned');
  assert.deepEqual(calls.replans[0].affectedKeys, []);
  assert.equal(calls.replans[0].interactionRelease, true, 'the original request options survive');
  assert.equal(calls.replans[0].reason, 'pipeline-reconcile-replan:interaction-fence');
});

test('recovery stays bounded to one attempt per generation, and a thrown plan still refetches', () => {
  const { calls, request } = loadRecovery();
  const plan = { generation: '12:0', sections: new Set(['launchpad']), affectedKeys: new Set(), options: {} };
  assert.equal(request(plan, 'stale-revision'), true);
  assert.equal(request(plan, 'interaction-fence'), false, 'the same generation is not retried twice');
  assert.deepEqual(calls.replans.map((options) => options.sections), [['launchpad']]);

  assert.equal(request({ generation: '13:0', sections: new Set(), affectedKeys: new Set(), options: {} }, 'failure'), true);
  assert.equal(calls.refreshes.length, 1);
  assert.equal(calls.refreshes[0].recoverySnapshot, true);
});
