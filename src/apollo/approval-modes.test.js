// ============================================================
// Orbit - Apollo approval mode classifier tests (Phase 2c)
// ============================================================
// Run via: node --test src/apollo/approval-modes.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyPlan, getCallBindingMetadata } from './approval-modes.js';
import { getBindingMetadata } from './registry.js';

function call(binding, params = {}) {
  return { binding, params };
}

function assertReason(result, reason) {
  assert.ok(
    result.reasons.some((candidate) => (
      candidate.type === reason.type &&
      candidate.binding === reason.binding
    )),
    `Expected reason ${JSON.stringify(reason)} in ${JSON.stringify(result.reasons)}`
  );
}

function assertNoReason(result, reason) {
  assert.equal(
    result.reasons.some((candidate) => (
      candidate.type === reason.type &&
      candidate.binding === reason.binding
    )),
    false,
    `Did not expect reason ${JSON.stringify(reason)} in ${JSON.stringify(result.reasons)}`
  );
}

test('registry fixtures match Phase 2c pre-resolved metadata facts', () => {
  const expected = {
    'orbit.status': { tier: 'Read', destructive: false, affectsProduction: false, batchable: true },
    'orbit.completions': { tier: 'Read', destructive: false, affectsProduction: false, batchable: true },
    'orbit.queueList': { tier: 'Read', destructive: false, affectsProduction: false, batchable: true },
    'orbit.queuePrompt': { tier: 'Queue', destructive: false, affectsProduction: false, batchable: false },
    'orbit.cancelPrompt': { tier: 'Queue', destructive: true, affectsProduction: false, batchable: false },
    'orbit.approvePrompt': { tier: 'Queue', destructive: false, affectsProduction: false, batchable: false },
    'orbit.stopServer': { tier: 'Operate', destructive: true, affectsProduction: false, batchable: false },
    'orbit.promoteSandbox': { tier: 'Operate', destructive: true, affectsProduction: true, batchable: false },
    'orbit.triggerDeploy': { tier: 'Build', destructive: false, affectsProduction: true, batchable: false },
    'orbit.generateImage': { tier: 'Generate', destructive: false, affectsProduction: false, batchable: true },
    'orbit.embedImage': { tier: 'Operate', destructive: true, affectsProduction: false, batchable: false },
  };

  for (const [binding, fields] of Object.entries(expected)) {
    const meta = getBindingMetadata(binding);
    assert.ok(meta, `Missing registry fixture ${binding}`);
    assert.deepEqual({
      tier: meta.tier,
      destructive: meta.destructive,
      affectsProduction: meta.affectsProduction,
      batchable: meta.batchable,
    }, fields);
  }
});

test('#1 single orbit.status call returns Mode 1', () => {
  const plan = [call('orbit.status', { projectSlug: 'orbit' })];
  assert.deepEqual(classifyPlan(plan), {
    mode: 'mode1',
    binding: 'orbit.status',
    calls: plan,
  });
});

test('#2 three orbit.generateImage calls with different params return Mode 1', () => {
  const plan = [
    call('orbit.generateImage', { prompt: 'one' }),
    call('orbit.generateImage', { prompt: 'two' }),
    call('orbit.generateImage', { prompt: 'three' }),
  ];
  const result = classifyPlan(plan);
  assert.equal(result.mode, 'mode1');
  assert.equal(result.binding, 'orbit.generateImage');
  assert.deepEqual(result.calls, plan);
});

test('#3 status plus completions is not Mode 1', () => {
  const result = classifyPlan([
    call('orbit.status'),
    call('orbit.status'),
    call('orbit.completions'),
  ]);
  assert.notEqual(result.mode, 'mode1');
});

test('#4 destructive orbit.cancelPrompt forces Mode 2 without non-batchable reason', () => {
  const plan = [call('orbit.cancelPrompt')];
  const result = classifyPlan(plan);
  assert.equal(result.mode, 'mode2');
  assert.deepEqual(result.steps, plan);
  assertReason(result, { type: 'destructive', binding: 'orbit.cancelPrompt' });
  assertNoReason(result, { type: 'non-batchable', binding: 'orbit.cancelPrompt' });
});

test('#5 affectsProduction orbit.promoteSandbox forces Mode 2', () => {
  const result = classifyPlan([call('orbit.promoteSandbox')]);
  assert.equal(result.mode, 'mode2');
  assertReason(result, { type: 'affectsProduction', binding: 'orbit.promoteSandbox' });
});

test('#6 destructive orbit.stopServer forces whole mixed plan to Mode 2', () => {
  const plan = [call('orbit.status'), call('orbit.stopServer'), call('orbit.status')];
  const result = classifyPlan(plan);
  assert.equal(result.mode, 'mode2');
  assert.deepEqual(result.steps, plan);
  assertReason(result, { type: 'destructive', binding: 'orbit.stopServer' });
});

test('#7 affectsProduction orbit.triggerDeploy forces Mode 2', () => {
  const result = classifyPlan([call('orbit.triggerDeploy')]);
  assert.equal(result.mode, 'mode2');
  assertReason(result, { type: 'affectsProduction', binding: 'orbit.triggerDeploy' });
});

test('#8 heterogeneous batchable singletons collapse to Mode 2 with both reasons', () => {
  const result = classifyPlan([call('orbit.status'), call('orbit.completions')]);
  assert.equal(result.mode, 'mode2');
  assert.deepEqual(result.reasons, [
    { type: 'heterogeneous', binding: 'orbit.status' },
    { type: 'heterogeneous', binding: 'orbit.completions' },
  ]);
});

test('#9 single non-batchable orbit.queuePrompt returns Mode 2', () => {
  const result = classifyPlan([call('orbit.queuePrompt')]);
  assert.equal(result.mode, 'mode2');
  assert.deepEqual(result.reasons, [{ type: 'non-batchable', binding: 'orbit.queuePrompt' }]);
});

test('#10 homogeneous non-batchable orbit.queuePrompt calls stay Mode 2', () => {
  const result = classifyPlan([
    call('orbit.queuePrompt', { content: 'one' }),
    call('orbit.queuePrompt', { content: 'two' }),
  ]);
  assert.equal(result.mode, 'mode2');
  assert.deepEqual(result.reasons, [
    { type: 'non-batchable', binding: 'orbit.queuePrompt' },
    { type: 'non-batchable', binding: 'orbit.queuePrompt' },
  ]);
});

test('#11 contiguous status group plus queuePrompt returns Mode 3', () => {
  const result = classifyPlan([call('orbit.status'), call('orbit.status'), call('orbit.queuePrompt')]);
  assert.equal(result.mode, 'mode3');
  assert.equal(result.groups.length, 2);
  assert.equal(result.groups[0].mode, 'mode1');
  assert.equal(result.groups[0].binding, 'orbit.status');
  assert.equal(result.groups[0].calls.length, 2);
  assert.equal(result.groups[1].mode, 'mode2');
  assert.deepEqual(result.groups[1].steps, [call('orbit.queuePrompt')]);
  assert.deepEqual(result.groups[1].reasons, [{ type: 'non-batchable', binding: 'orbit.queuePrompt' }]);
});

test('#12 queuePrompt, status pair, queuePrompt returns Mode 3 in input order', () => {
  const result = classifyPlan([
    call('orbit.queuePrompt', { content: 'one' }),
    call('orbit.status'),
    call('orbit.status'),
    call('orbit.queuePrompt', { content: 'two' }),
  ]);
  assert.equal(result.mode, 'mode3');
  assert.deepEqual(result.groups.map((group) => group.mode), ['mode2', 'mode1', 'mode2']);
  assert.deepEqual(result.groups[0].steps, [call('orbit.queuePrompt', { content: 'one' })]);
  assert.equal(result.groups[1].binding, 'orbit.status');
  assert.equal(result.groups[1].calls.length, 2);
  assert.deepEqual(result.groups[2].steps, [call('orbit.queuePrompt', { content: 'two' })]);
});

test('#13 destructive embedImage forces Mode 2 and prevents Mode 3 extraction', () => {
  const plan = [
    call('orbit.generateImage', { prompt: 'one' }),
    call('orbit.generateImage', { prompt: 'two' }),
    call('orbit.generateImage', { prompt: 'three' }),
    call('orbit.embedImage'),
  ];
  const result = classifyPlan(plan);
  assert.equal(result.mode, 'mode2');
  assert.deepEqual(result.steps, plan);
  assertReason(result, { type: 'destructive', binding: 'orbit.embedImage' });
});

test('#14 empty array throws', () => {
  assert.throws(() => classifyPlan([]), /non-empty array/);
});

test('#15 non-array input throws', () => {
  assert.throws(() => classifyPlan(null), /non-empty array/);
});

test('#16 unknown binding fails safe with legible reason', () => {
  const result = classifyPlan([call('orbit.nonexistent')]);
  assert.equal(result.mode, 'mode2');
  assert.deepEqual(result.reasons, [{ type: 'unknown-binding', binding: 'orbit.nonexistent' }]);
});

test('#17 single Mode-1-eligible call returns Mode 1', () => {
  assert.equal(classifyPlan([call('orbit.status')]).mode, 'mode1');
});

test('#18 classifying the same plan twice returns deep-equal results', () => {
  const plan = [call('orbit.status'), call('orbit.status'), call('orbit.queuePrompt')];
  assert.deepEqual(classifyPlan(plan), classifyPlan(plan));
});

test('#19 classifyPlan does not mutate input', () => {
  const plan = [call('orbit.status', { projectSlug: 'orbit' }), call('orbit.queuePrompt', { content: 'x' })];
  const snapshot = structuredClone(plan);
  classifyPlan(plan);
  assert.deepEqual(plan, snapshot);
});

test('#20 non-contiguous status calls preserve Mode 2 singleton order', () => {
  const result = classifyPlan([call('orbit.status'), call('orbit.queuePrompt'), call('orbit.status')]);
  assert.equal(result.mode, 'mode2');
  assert.deepEqual(result.reasons, [
    { type: 'heterogeneous', binding: 'orbit.status' },
    { type: 'non-batchable', binding: 'orbit.queuePrompt' },
    { type: 'heterogeneous', binding: 'orbit.status' },
  ]);
});

test('#21 all heterogeneous batchable calls return Mode 2, not Mode 3', () => {
  const result = classifyPlan([call('orbit.status'), call('orbit.completions'), call('orbit.queueList')]);
  assert.equal(result.mode, 'mode2');
  assert.deepEqual(result.reasons, [
    { type: 'heterogeneous', binding: 'orbit.status' },
    { type: 'heterogeneous', binding: 'orbit.completions' },
    { type: 'heterogeneous', binding: 'orbit.queueList' },
  ]);
});

test('#22 two same-name batchable calls return Mode 1, not Mode 3', () => {
  const result = classifyPlan([call('orbit.status'), call('orbit.status')]);
  assert.equal(result.mode, 'mode1');
  assert.equal(result.binding, 'orbit.status');
});

test('#23 remaining Read batchable bindings can form Mode 1 groups', () => {
  for (const binding of [
    'orbit.serverStatus',
    'orbit.sandboxStatus',
    'orbit.readFile',
    'orbit.listFiles',
    'orbit.getContextFiles',
  ]) {
    const result = classifyPlan([call(binding), call(binding)]);
    assert.equal(result.mode, 'mode1', binding);
    assert.equal(result.binding, binding);
  }
});

test('#24 remaining non-batchable non-forced bindings return Mode 2', () => {
  for (const binding of [
    'orbit.approvePrompt',
    'orbit.startServer',
    'orbit.createSandboxSession',
  ]) {
    const result = classifyPlan([call(binding)]);
    assert.equal(result.mode, 'mode2', binding);
    assert.deepEqual(result.reasons, [{ type: 'non-batchable', binding }]);
  }
});

test('#24b affectsProduction orbit.triggerBuild forces Mode 2', () => {
  const result = classifyPlan([call('orbit.triggerBuild')]);
  assert.equal(result.mode, 'mode2');
  assertReason(result, { type: 'affectsProduction', binding: 'orbit.triggerBuild' });
});

test('#25 remaining destructive binding discardSandbox forces Mode 2', () => {
  const result = classifyPlan([call('orbit.discardSandbox')]);
  assert.equal(result.mode, 'mode2');
  assertReason(result, { type: 'destructive', binding: 'orbit.discardSandbox' });
});

test('#26 reasons use call binding, not metadata.name', () => {
  const result = classifyPlan([call('orbit.approvePrompt')]);
  assert.deepEqual(result.reasons, [{ type: 'non-batchable', binding: 'orbit.approvePrompt' }]);
});

// ── Phase 3: Operate-surface + gitStatus classification ────────────────────

test('#27 orbit.promoteSandbox classifies as forced Mode 2 (affectsProduction)', () => {
  const result = classifyPlan([call('orbit.promoteSandbox')]);
  assert.equal(result.mode, 'mode2');
  assertReason(result, { type: 'affectsProduction', binding: 'orbit.promoteSandbox' });
});

test('#28 orbit.gitAddCommitPush classifies as forced Mode 2 (destructive + affectsProduction)', () => {
  const result = classifyPlan([call('orbit.gitAddCommitPush')]);
  assert.equal(result.mode, 'mode2');
  assertReason(result, { type: 'destructive', binding: 'orbit.gitAddCommitPush' });
  assertReason(result, { type: 'affectsProduction', binding: 'orbit.gitAddCommitPush' });
});

test('#29 orbit.stopServer classifies as Mode 2 (destructive, non-batchable)', () => {
  const result = classifyPlan([call('orbit.stopServer')]);
  assert.equal(result.mode, 'mode2');
  assertReason(result, { type: 'destructive', binding: 'orbit.stopServer' });
});

test('#30 orbit.startServer classifies as Mode 2 (non-batchable Operate, not forced)', () => {
  const result = classifyPlan([call('orbit.startServer')]);
  assert.equal(result.mode, 'mode2');
  assert.deepEqual(result.reasons, [{ type: 'non-batchable', binding: 'orbit.startServer' }]);
});

test('#31 orbit.gitStatus classifies as Mode 1 (Read tier, batchable)', () => {
  const result = classifyPlan([call('orbit.gitStatus')]);
  assert.equal(result.mode, 'mode1');
  assert.equal(result.binding, 'orbit.gitStatus');
});

test('#32 orbit_neon_query SELECT resolves read metadata without throwing', () => {
  const plan = [call('orbit_neon_query', { project: 'orbit', sql: 'SELECT id FROM prompts' })];
  const meta = getCallBindingMetadata(plan[0]);
  assert.deepEqual({
    tier: meta.tier,
    destructive: meta.destructive,
    affectsProduction: meta.affectsProduction,
    batchable: meta.batchable,
  }, {
    tier: 'Read',
    destructive: false,
    affectsProduction: false,
    batchable: false,
  });
  assert.equal(classifyPlan(plan).mode, 'mode2');
  assert.deepEqual(classifyPlan(plan).reasons, [{ type: 'non-batchable', binding: 'orbit_neon_query' }]);
});

test('#33 orbit_neon_query write marker forces Mode 2 confirmation metadata', () => {
  const plan = [call('orbit_neon_query', { project: 'orbit', sql: '/* orbit:write */ UPDATE users SET name = name' })];
  const meta = getCallBindingMetadata(plan[0]);
  assert.deepEqual({
    tier: meta.tier,
    destructive: meta.destructive,
    affectsProduction: meta.affectsProduction,
    batchable: meta.batchable,
  }, {
    tier: 'Operate',
    destructive: false,
    affectsProduction: true,
    batchable: false,
  });
  const result = classifyPlan(plan);
  assert.equal(result.mode, 'mode2');
  assertReason(result, { type: 'affectsProduction', binding: 'orbit_neon_query' });
});

test('#34 orbit_supabase_query SELECT and write marker use dynamic SQL metadata', () => {
  const readMeta = getCallBindingMetadata(call('orbit_supabase_query', { project: 'orbit', sql: 'SELECT * FROM profiles' }));
  assert.equal(readMeta.tier, 'Read');
  assert.equal(readMeta.affectsProduction, false);

  const writeResult = classifyPlan([
    call('orbit_supabase_query', { project: 'orbit', sql: '/* orbit:write */ DELETE FROM profiles WHERE id = 1' }),
  ]);
  assert.equal(writeResult.mode, 'mode2');
  assertReason(writeResult, { type: 'affectsProduction', binding: 'orbit_supabase_query' });
});
