// ============================================================
// Orbit — Apollo Queue Bindings tests (Phase 2b-1)
// ============================================================
// Run via: node scripts/run-electron-node-test.mjs src/apollo/bindings/queue.test.js
//
// Helpers are stubbed via config._helpers (DI) to avoid touching
// the live SQLite queue. Validation-failure tests need no helpers.

import test from 'node:test';
import assert from 'node:assert/strict';
import { isEnvelope } from '../envelope.js';
import { withApolloContext } from '../context-storage.js';

// ── Shared fixtures ─────────────────────────────────────────────────────────

const fixturePrompt = body => `[Orbit] Prompt #NEXT — Binding fixture\ncomplexity: low\naudit: false\n\n${body}`;

const CTX = { conversationId: 'test-conv-queue', turnId: 'test-turn-queue' };

const MOCK_CONFIG = {
  projects: {
    orbit: {
      path: 'C:/Sivants Projects/orbit',
      display_name: 'Orbit',
      completion_log: 'COMPLETION_LOG.md',
      context_dir: 'context',
    },
  },
};

// Helper builders for config injection
const withHelper = (helpers) => ({ ...MOCK_CONFIG, _helpers: helpers });

// Cached module reference — populated by first test
let mod;

// ── Module load ─────────────────────────────────────────────────────────────

test('queue.js module loads without throwing (registry assertion passes)', async () => {
  mod = await import('./queue.js');
  assert.ok(mod.queuePrompt, 'queuePrompt export exists');
  assert.ok(mod.cancelPrompt, 'cancelPrompt export exists');
  assert.ok(mod.approvePrompt, 'approvePrompt export exists');
});

test('all 3 exports are functions', async () => {
  const m = await import('./queue.js');
  for (const name of ['queuePrompt', 'cancelPrompt', 'approvePrompt']) {
    assert.equal(typeof m[name], 'function', `${name} should be a function`);
  }
});

// ── orbit.queuePrompt ───────────────────────────────────────────────────────

test('queuePrompt() rejects missing headers before calling the queue helper, then accepts the correction', async () => {
  let inserts = 0;
  const config = withHelper({ queueEnqueue: () => { inserts++; return { queued: true, id: 99 }; } });
  for (const content of ['complexity: medium\nBody.', '[Orbit] Prompt #NEXT — Title\naudit: false', '[Orbit] Prompt #NEXT — Title\ncomplexity: low']) {
    const result = await withApolloContext(CTX, () => mod.queuePrompt(config, { projectSlug: 'orbit', content }));
    assert.equal(result.status, 'failed_recoverable');
    assert.match(result.reason, /resubmit/);
    assert.equal(inserts, 0);
  }
  const result = await withApolloContext(CTX, () => mod.queuePrompt(config, { projectSlug: 'orbit', content: fixturePrompt('Body.') }));
  assert.equal(result.status, 'ok');
  assert.equal(inserts, 1);
});

test('queuePrompt() success: stub returns queued:true with assignedNumber', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.queuePrompt(
      withHelper({ queueEnqueue: () => ({ queued: true, id: 100, assignedNumber: '1900' }) }),
      { projectSlug: 'orbit', content: fixturePrompt('test prompt content') },
    ),
  );
  assert.ok(isEnvelope(result), 'should be a valid envelope');
  assert.equal(result.status, 'ok');
  assert.equal(result.data.promptId, 100);
  assert.equal(result.data.assignedNumber, '1900');
  assert.ok(result.summary.includes('1900'), 'summary should include assigned number');
});

test('queuePrompt() kicks off Memtrace preflight after queue insert', async () => {
  const calls = [];
  const result = await withApolloContext(CTX, () =>
    mod.queuePrompt(
      withHelper({
        queueEnqueue: () => ({ queued: true, id: 101, assignedNumber: null }),
        kickOffMemtracePreflight: (...args) => calls.push(args),
      }),
      { projectSlug: 'orbit', content: fixturePrompt('preflight test content') },
    ),
  );
  assert.equal(result.status, 'ok');
  assert.deepEqual(calls, [[101, 'orbit', fixturePrompt('preflight test content')]]);
});

test('queuePrompt() returns failed_recoverable when projectSlug is missing', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.queuePrompt(MOCK_CONFIG, { content: 'test' }),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('projectSlug'), 'reason should mention projectSlug');
});

test('queuePrompt() returns failed_recoverable when content is missing', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.queuePrompt(MOCK_CONFIG, { projectSlug: 'orbit' }),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('content'), 'reason should mention content');
});

test('queuePrompt() returns failed_recoverable when helper returns queued:false', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.queuePrompt(
      withHelper({ queueEnqueue: () => ({ queued: false, message: 'DB busy' }) }),
      { projectSlug: 'orbit', content: fixturePrompt('test content') },
    ),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('DB busy'), 'reason should preserve helper message');
});

test('queuePrompt() returns failed_terminal when helper throws', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.queuePrompt(
      withHelper({ queueEnqueue: () => { throw new Error('DB locked'); } }),
      { projectSlug: 'orbit', content: fixturePrompt('test content') },
    ),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_terminal');
  assert.ok(result.reason.includes('DB locked'), 'reason should include the error message');
});

test('queuePrompt() produces valid audit-logged envelope inside withApolloContext', async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => {
    if (args[0] === '[apollo-audit-failure]') errors.push(args);
    else originalError(...args);
  };
  try {
    const result = await withApolloContext(CTX, () =>
      mod.queuePrompt(
        withHelper({ queueEnqueue: () => ({ queued: true, id: 200, assignedNumber: null }) }),
        { projectSlug: 'orbit', content: fixturePrompt('audit test content') },
      ),
    );
    assert.ok(isEnvelope(result));
    assert.equal(result.status, 'ok');
    assert.equal(errors.length, 0, 'no [apollo-audit-failure] should be logged');
  } finally {
    console.error = originalError;
  }
});

// ── orbit.cancelPrompt ──────────────────────────────────────────────────────

test('cancelPrompt() success: stub returns cancelled:true', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.cancelPrompt(
      withHelper({ cancelPrompt: () => ({ cancelled: true }) }),
      { projectSlug: 'orbit', promptId: 42 },
    ),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.cancelled, true);
  assert.equal(result.data.promptId, 42);
  assert.ok(result.summary.includes('42'), 'summary should mention promptId');
});

test('cancelPrompt() returns failed_recoverable when projectSlug is missing', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.cancelPrompt(MOCK_CONFIG, { promptId: 42 }),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('projectSlug'), 'reason should mention projectSlug');
});

test('cancelPrompt() returns failed_recoverable when promptId is missing', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.cancelPrompt(MOCK_CONFIG, { projectSlug: 'orbit' }),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('promptId'), 'reason should mention promptId');
});

test('cancelPrompt() returns failed_recoverable when prompt is not in cancellable state', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.cancelPrompt(
      withHelper({ cancelPrompt: () => ({ cancelled: false, reason: "Entry #42 is 'running', cannot cancel", entryStatus: 'running' }) }),
      { projectSlug: 'orbit', promptId: 42 },
    ),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(
    result.reason.includes('running') || result.reason.includes('cancel'),
    'reason should mention the blocking status or cancellation issue',
  );
});

test('cancelPrompt() returns failed_terminal when helper throws', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.cancelPrompt(
      withHelper({ cancelPrompt: () => { throw new Error('DB error'); } }),
      { projectSlug: 'orbit', promptId: 42 },
    ),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_terminal');
  assert.ok(result.reason.includes('DB error'));
});

test('cancelPrompt() produces valid audit-logged envelope inside withApolloContext', async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => {
    if (args[0] === '[apollo-audit-failure]') errors.push(args);
    else originalError(...args);
  };
  try {
    const result = await withApolloContext(CTX, () =>
      mod.cancelPrompt(
        withHelper({ cancelPrompt: () => ({ cancelled: true }) }),
        { projectSlug: 'orbit', promptId: 99 },
      ),
    );
    assert.ok(isEnvelope(result));
    assert.equal(result.status, 'ok');
    assert.equal(errors.length, 0, 'no [apollo-audit-failure] should be logged');
  } finally {
    console.error = originalError;
  }
});

// ── orbit.approvePrompt ─────────────────────────────────────────────────────

test('approvePrompt() success: stub returns approved:true', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.approvePrompt(
      withHelper({ approvePrompt: () => ({ approved: true }) }),
      { projectSlug: 'orbit', promptId: 55 },
    ),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.approved, true);
  assert.equal(result.data.promptId, 55);
  assert.ok(result.summary.includes('55'), 'summary should mention promptId');
});

test('approvePrompt() returns failed_recoverable when projectSlug is missing', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.approvePrompt(MOCK_CONFIG, { promptId: 55 }),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('projectSlug'));
});

test('approvePrompt() returns failed_recoverable when promptId is missing', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.approvePrompt(MOCK_CONFIG, { projectSlug: 'orbit' }),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('promptId'));
});

test('approvePrompt() returns failed_recoverable when prompt is not approvable', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.approvePrompt(
      withHelper({ approvePrompt: () => ({ approved: false, reason: "Entry #55 is 'pending', not pending_approval or pending_review." }) }),
      { projectSlug: 'orbit', promptId: 55 },
    ),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('pending') || result.reason.includes('55'));
});

test('approvePrompt() returns failed_terminal when helper throws', async () => {
  const result = await withApolloContext(CTX, () =>
    mod.approvePrompt(
      withHelper({ approvePrompt: () => { throw new Error('DB write failure'); } }),
      { projectSlug: 'orbit', promptId: 55 },
    ),
  );
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_terminal');
  assert.ok(result.reason.includes('DB write failure'));
});

test('approvePrompt() produces valid audit-logged envelope inside withApolloContext', async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => {
    if (args[0] === '[apollo-audit-failure]') errors.push(args);
    else originalError(...args);
  };
  try {
    const result = await withApolloContext(CTX, () =>
      mod.approvePrompt(
        withHelper({ approvePrompt: () => ({ approved: true }) }),
        { projectSlug: 'orbit', promptId: 77 },
      ),
    );
    assert.ok(isEnvelope(result));
    assert.equal(result.status, 'ok');
    assert.equal(errors.length, 0, 'no [apollo-audit-failure] should be logged');
  } finally {
    console.error = originalError;
  }
});
