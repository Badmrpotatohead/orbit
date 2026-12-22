// ============================================================
// Orbit — Apollo Audit Wrapper tests (Phase 1d)
// ============================================================
// Run via: node --test src/apollo/audit-wrapper.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { _createWithAudit } from './audit-wrapper.js';
import { withApolloContext } from './context-storage.js';
import { ok, failedTerminal } from './envelope.js';

// Test 1: Inside withApolloContext, audit log emitted with scope IDs
test('wrapped binding inside withApolloContext produces audit with scope IDs', async () => {
  const logs = [];
  const withAudit = _createWithAudit((entry) => logs.push(entry));

  const binding = withAudit('orbit.test', function (config, { projectSlug } = {}) {
    return ok({ value: 42 }, 'test ok');
  });

  await withApolloContext({ conversationId: 'c1', turnId: 't1' }, async () => {
    const result = await binding({}, { projectSlug: 'orbit' });
    assert.equal(result.status, 'ok');
  });

  assert.equal(logs.length, 1);
  assert.equal(logs[0].binding, 'orbit.test');
  assert.equal(logs[0].conversationId, 'c1');
  assert.equal(logs[0].turnId, 't1');
  assert.equal(logs[0].projectSlug, 'orbit');
});

// Test 2: Without withApolloContext and without ctx → zero audit lines
test('wrapped binding without context produces zero audit lines', async () => {
  const logs = [];
  const withAudit = _createWithAudit((entry) => logs.push(entry));

  const binding = withAudit('orbit.test', function () {
    return ok({ value: 42 }, 'test ok');
  });

  const result = await binding({}, {});
  assert.equal(result.status, 'ok');
  assert.equal(logs.length, 0);
});

// Test 3: Legacy ctx param (backward compat fallback)
test('legacy ctx param produces audit line when no ALS active', async () => {
  const logs = [];
  const withAudit = _createWithAudit((entry) => logs.push(entry));

  const binding = withAudit('orbit.test', function (config, params) {
    return ok({ value: 42 }, 'test ok');
  });

  const ctx = { conversationId: 'legacy-c', turnId: 'legacy-t' };
  const result = await binding({}, { projectSlug: 'x' }, ctx);
  assert.equal(result.status, 'ok');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].conversationId, 'legacy-c');
  assert.equal(logs[0].turnId, 'legacy-t');
});

// Test 4: ALS wins over legacy ctx param
test('ALS context wins over legacy ctx param', async () => {
  const logs = [];
  const withAudit = _createWithAudit((entry) => logs.push(entry));

  const binding = withAudit('orbit.test', function (config, params) {
    return ok({ value: 42 }, 'test ok');
  });

  const legacyCtx = { conversationId: 'legacy', turnId: 'legacy-t' };
  await withApolloContext({ conversationId: 'als', turnId: 'als-t' }, async () => {
    await binding({}, { projectSlug: 'x' }, legacyCtx);
  });

  assert.equal(logs.length, 1);
  assert.equal(logs[0].conversationId, 'als');
  assert.equal(logs[0].turnId, 'als-t');
});

// Test 5: Audit throw → envelope returned, console.error called
test('audit throw: envelope returned correctly, error routed to console.error', async () => {
  const throwingAudit = () => { throw new Error('audit boom'); };
  const withAudit = _createWithAudit(throwingAudit);

  const binding = withAudit('orbit.test', function () {
    return ok({ value: 42 }, 'test ok');
  });

  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);

  try {
    const result = await withApolloContext({ conversationId: 'c1', turnId: 't1' }, async () => {
      return binding({}, {});
    });
    assert.equal(result.status, 'ok');
    assert.equal(result.data.value, 42);
    assert.equal(errors.length, 1);
    assert.equal(errors[0][0], '[apollo-audit-failure]');
  } finally {
    console.error = originalError;
  }
});

// Test 6: Binding throw propagates unchanged, no audit line
test('binding throw propagates unchanged, no audit line emitted', async () => {
  const logs = [];
  const withAudit = _createWithAudit((entry) => logs.push(entry));

  const binding = withAudit('orbit.test', function () {
    throw new Error('binding boom');
  });

  await withApolloContext({ conversationId: 'c1', turnId: 't1' }, async () => {
    await assert.rejects(() => binding({}, {}), { message: 'binding boom' });
  });

  assert.equal(logs.length, 0);
});

// Test 7: Concurrency — parallel scopes don't cross-contaminate
test('concurrency: parallel withApolloContext scopes keep separate IDs', async () => {
  const logs = [];
  const withAudit = _createWithAudit((entry) => logs.push(entry));

  const slowBinding = withAudit('orbit.slow', async function (config, { projectSlug } = {}) {
    const delay = projectSlug === 'a' ? 50 : 20;
    await new Promise(r => setTimeout(r, delay));
    return ok({ project: projectSlug }, `done ${projectSlug}`);
  });

  await Promise.all([
    withApolloContext({ conversationId: 'A', turnId: 'tA' }, async () => {
      return slowBinding({}, { projectSlug: 'a' });
    }),
    withApolloContext({ conversationId: 'B', turnId: 'tB' }, async () => {
      return slowBinding({}, { projectSlug: 'b' });
    }),
  ]);

  assert.equal(logs.length, 2);
  const entryA = logs.find(l => l.projectSlug === 'a');
  const entryB = logs.find(l => l.projectSlug === 'b');
  assert.ok(entryA, 'audit entry for A exists');
  assert.ok(entryB, 'audit entry for B exists');
  assert.equal(entryA.conversationId, 'A');
  assert.equal(entryA.turnId, 'tA');
  assert.equal(entryB.conversationId, 'B');
  assert.equal(entryB.turnId, 'tB');
});

// Test 8: Same conversation, different turns
test('same conversation different turns: correct pairing', async () => {
  const logs = [];
  const withAudit = _createWithAudit((entry) => logs.push(entry));

  const binding = withAudit('orbit.test', async function (config, { projectSlug } = {}) {
    const delay = projectSlug === 'first' ? 40 : 15;
    await new Promise(r => setTimeout(r, delay));
    return ok({}, `done ${projectSlug}`);
  });

  await Promise.all([
    withApolloContext({ conversationId: 'conv', turnId: 'turn1' }, () => binding({}, { projectSlug: 'first' })),
    withApolloContext({ conversationId: 'conv', turnId: 'turn2' }, () => binding({}, { projectSlug: 'second' })),
  ]);

  assert.equal(logs.length, 2);
  const first = logs.find(l => l.projectSlug === 'first');
  const second = logs.find(l => l.projectSlug === 'second');
  assert.equal(first.turnId, 'turn1');
  assert.equal(second.turnId, 'turn2');
});

// Test 9: durationMs is computed and present
test('durationMs is computed and present in audit entry', async () => {
  const logs = [];
  const withAudit = _createWithAudit((entry) => logs.push(entry));

  const binding = withAudit('orbit.test', async function () {
    await new Promise(r => setTimeout(r, 10));
    return ok({}, 'done');
  });

  await withApolloContext({ conversationId: 'c1', turnId: 't1' }, () => binding({}, {}));

  assert.equal(logs.length, 1);
  assert.equal(typeof logs[0].durationMs, 'number');
  assert.ok(logs[0].durationMs >= 5, `durationMs should be >= 5, got ${logs[0].durationMs}`);
});

// Test 10: params extraction — logs parameters, not config or ctx
test('params extraction: logs parameters correctly', async () => {
  const logs = [];
  const withAudit = _createWithAudit((entry) => logs.push(entry));

  const binding = withAudit('orbit.test', function (config, { projectSlug, count } = {}) {
    return ok({}, 'done');
  });

  const ctx = { conversationId: 'c1', turnId: 't1' };
  await binding({ big: 'config' }, { projectSlug: 'x', count: 5 }, ctx);

  assert.equal(logs.length, 1);
  assert.deepStrictEqual(logs[0].parameters, { projectSlug: 'x', count: 5 });
});

// Test 11: projectSlug extraction — present when in params, null when absent
test('projectSlug extraction: present when in params, null when absent', async () => {
  const logs = [];
  const withAudit = _createWithAudit((entry) => logs.push(entry));

  const withSlug = withAudit('orbit.test', function () {
    return ok({}, 'done');
  });
  const withoutSlug = withAudit('orbit.status', function () {
    return ok({}, 'done');
  });

  const ctx = { conversationId: 'c1', turnId: 't1' };
  await withSlug({}, { projectSlug: 'myproj' }, ctx);
  await withoutSlug({}, {}, ctx);

  assert.equal(logs.length, 2);
  assert.equal(logs[0].projectSlug, 'myproj');
  assert.equal(logs[1].projectSlug, null);
});
