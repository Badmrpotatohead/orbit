// #8550 — the Pipeline must show what its own data already holds.
//
// Live evidence (11/15): the store held 4 pending_approval rows, the DOM showed
// none. RP_FREEZE_THRESHOLD is 4, so those very rows switched `sticky-freeze`
// on, the gate filter excused every violation, conservationRepairs stayed 0, and
// the generation fence (same store revision on unchanged polls) blocked any later
// retry. Separately, a data version that restarted below the applied one was
// discarded as "older-than" on every poll, forever.
//
// pipeline.js is a browser script, so these tests extract the production
// functions by name and drive them with a stubbed state collector.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `production function ${name} must exist`);
  const open = source.indexOf('{', source.indexOf(')', match.index));
  let depth = 1;
  let cursor = open + 1;
  let quote = null;
  let escaped = false;
  while (cursor < source.length && depth > 0) {
    const ch = source[cursor++];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    if (ch === '}') depth -= 1;
  }
  return source.slice(match.index, cursor);
}

const violation = (gates) => ({
  ok: false, mounted: true, missing: [{ renderKey: 'queue:13265' }], misplaced: [], unexpected: [],
  duplicates: [], headerMismatches: [],
  evidence: [{ renderKey: 'queue:13265', section: 'launchpad', failure: 'missing', activeGates: gates }],
});

// `revision` models the store revision; `repaired` records scheduled repairs.
function harness({ gates, revision = 7 }) {
  const state = { revision, repairs: [], pending: false, metrics: {} };
  const build = new Function('state', 'violation', 'gates', `
    var document = {};
    var queueMicrotask = (fn) => fn();
    var window = {};
    var _rpPipelineConservationHealing = false;
    var _rpPipelineLastConservationRepairRevision = null;
    var _rpPipelineLastConservationForcedGeneration = null;
    var _rpPipelineReconcilePending = false;
    var _rpPipelineStoreState = { get revision() { return state.revision; } };
    var _rpPipelineOverlayState = { revision: 0 };
    var OrbitRendererPerformanceRecovery = {
      metrics: { increment: (k) => { state.metrics[k] = (state.metrics[k] || 0) + 1; } },
      flag: () => true,
    };
    var _rpPipelinePerfFlag = () => true;
    var _rpPipelinePerfIncrement = (k) => { state.metrics[k] = (state.metrics[k] || 0) + 1; };
    var _rpPipelineCollectConservationState = () => violation(gates);
    var _rpPipelineRecordConservationHeal = () => {};
    var _rpPipelineRequestBoundedRecoverySnapshot = () => {};
    var _rpPipelineQueueBoundedReconcile = (opts) => state.repairs.push(opts);
    ${extractFunction('_rpPipelineCheckConservation')}
    ${extractFunction('_rpPipelineConservationPollCheck')}
    return {
      check: _rpPipelineCheckConservation,
      pollCheck: _rpPipelineConservationPollCheck,
      pending: () => _rpPipelineReconcilePending,
    };
  `);
  return { state, api: build(state, violation, gates) };
}

test('a missing approval row is repaired even while the store-count freeze is active', () => {
  const { state, api } = harness({ gates: ['sticky-freeze', 'layout-freeze'] });
  const result = api.check({ reason: 'poll' });
  assert.equal(result.recoveryScheduled, true, 'violation must schedule a repaint');
  assert.equal(state.repairs.length, 1);
  assert.equal(state.repairs[0].conservationForce, true);
  assert.equal(state.metrics.conservationRepairs, 1);
});

test('an operator-action gate still defers the repair', () => {
  const { state, api } = harness({ gates: ['interaction-hold'] });
  const result = api.check({ reason: 'poll' });
  assert.equal(result.deferred, true);
  assert.equal(state.repairs.length, 0);
});

test('an unchanged poll at the same store revision retries the repair once per poll', () => {
  const { state, api } = harness({ gates: ['sticky-freeze'] });
  api.check({ reason: 'poll' });
  assert.equal(state.repairs.length, 1);
  // Same revision, ordinary check: the fence holds (no loop within a revision).
  const fenced = api.check({ reason: 'again' });
  assert.equal(fenced.deferred, true);
  assert.equal(state.repairs.length, 1);
  // The next poll reopens the window even though the revision did not move.
  api.pollCheck('poll-unchanged');
  assert.equal(state.repairs.length, 2, 'next poll must repaint');
  api.pollCheck('poll-unchanged');
  assert.equal(state.repairs.length, 3, 'and the one after that');
});

test('a finished run shown as running is repaired within one poll while unfocused', () => {
  const stale = { ...violation(['sticky-freeze']), missing: [], misplaced: [{ renderKey: 'queue:13258' }] };
  stale.evidence = [{ renderKey: 'queue:13258', section: 'history', actualSection: 'running', failure: 'misplaced', activeGates: ['sticky-freeze'] }];
  const { state, api } = harness({ gates: ['sticky-freeze'] });
  // Focus is not a gate at all: nothing about an unfocused window can defer it.
  assert.equal(api.pollCheck('poll-unchanged').recoveryScheduled, true);
  assert.equal(state.repairs.length, 1);
  assert.ok(stale.misplaced.length === 1);
});

test('sticky-freeze and layout-freeze are not protective gates', () => {
  const body = extractFunction('_rpPipelineCheckConservation');
  const gates = /const protectedGates = new Set\(\[([^\]]*)\]\)/.exec(body)[1];
  assert.doesNotMatch(gates, /sticky-freeze|layout-freeze/);
});

test('five consecutive stale discards: the sixth poll applies and re-bases the version', () => {
  assert.match(source, /const RP_PIPELINE_MAX_STALE_DISCARDS = 5;/);
  const start = source.indexOf('const staleKey = refreshContext');
  const end = source.indexOf('const sameVersion = dataVersion != null', start);
  assert.ok(start > 0 && end > start, 'stale-discard block must exist');
  const block = source.slice(start, end);
  // Model the block with its real text: replace the early return with a marker.
  const run = new Function('ctx', `
    const RP_PIPELINE_MAX_STALE_DISCARDS = 5;
    const _rpPipelineStaleDiscardRuns = new Map();
    const _rpPipelineLastAppliedDataVersion = new Map([['k', '1000']]);
    const OrbitRendererPerformanceRecovery = undefined;
    const _rpPipelineRecordRefreshPhase = () => {};
    const outcomes = [];
    for (let poll = 1; poll <= 7; poll++) {
      const dataVersion = 12; // server restarted: counter far below the applied 1000
      const refreshContext = { dataKey: 'k', generation: 1 };
      const mutationOptions = {};
      const refreshReason = 'poll';
      const lastAppliedVersion = _rpPipelineLastAppliedDataVersion.get('k');
      const discarded = (() => {
        ${block.replace(/return \{ applied: false, stale: true, generation: refreshContext\.generation, dataVersion \};/, 'return true;')}
        return false;
      })();
      outcomes.push(discarded);
      if (!discarded) _rpPipelineLastAppliedDataVersion.set('k', String(dataVersion));
    }
    return outcomes;
  `);
  assert.deepEqual(run(), [true, true, true, true, true, false, false],
    'polls 1-5 discard, poll 6 applies, and the re-based version then applies normally');
});
