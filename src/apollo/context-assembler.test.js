// ============================================================
// Orbit — Apollo Context Assembler tests (Phase 1b)
// ============================================================
// Run via: node --test src/apollo/context-assembler.test.js
//
// Strategy: inject stub bindings via the _bindings option so tests
// run without a live Orbit instance. Each test verifies a specific
// behavioural contract from the Phase 1b spec.

import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleContext } from './context-assembler.js';
import { buildSystemPrompt } from './system-prompt.js';
import { failedRecoverable, failedTerminal } from './envelope.js';
import { buildRecentCompletionSnapshot } from './recent-completions.js';

// ── Shared fixtures ───────────────────────────────────────────────────────

const STUB_CONFIG = {
  projects: {
    orbit: {
      path: 'C:/Sivants Projects/orbit',
      display_name: 'Orbit',
      completion_log: 'COMPLETION_LOG.md',
      context_dir: 'context',
      servers: [],
    },
  },
};

const BASE_OPTIONS = {
  activeProjectSlug: 'orbit',
  conversationId: 'test-conv-1',
  turnId: 'test-turn-1',
};

// ── Stub helpers ──────────────────────────────────────────────────────────

function okEnvelope(data, summary = 'ok') {
  return { status: 'ok', data, summary };
}

/** Returns stubs that produce realistic ok envelopes. */
function makeHappyStubs(overrides = {}) {
  return {
    status: async () => okEnvelope(
      { slug: 'orbit', name: 'Orbit', path: 'C:/Sivants Projects/orbit', color: '#0EA5E9' },
      'status ok',
    ),
    queueList: async () => okEnvelope(
      [{ id: 1, project: 'orbit', status: 'pending', promptNumber: 100, description: 'task', createdAt: '2026-01-01' }],
      'queue ok',
    ),
    completions: async () => okEnvelope(
      { showing: 2, entries: [{ number: '99', description: 'last' }, { number: '98', description: 'prev' }] },
      'completions ok',
    ),
    serverStatus: async () => okEnvelope(
      [{ name: 'dev', status: 'stopped', port: 4853 }],
      'servers ok',
    ),
    sandboxStatus: async () => okEnvelope(
      { active: [], all: [] },
      'sandbox ok',
    ),
    ...overrides,
  };
}

/** Returns stubs where every binding returns failedTerminal. */
function makeAllFailStubs() {
  const fail = async () => failedTerminal('boom', 'everything broken');
  return { status: fail, queueList: fail, completions: fail, serverStatus: fail, sandboxStatus: fail };
}

/** Returns stubs that spy on invocations. */
function makeSpyStubs(returnFn) {
  const calls = { status: [], queueList: [], completions: [], serverStatus: [], sandboxStatus: [] };
  const wrap = (name, fn) => async (config, params, ctx) => {
    calls[name].push({ config, params, ctx, startTime: Date.now() });
    return fn(config, params, ctx);
  };
  const base = makeHappyStubs();
  const stubs = {
    status: wrap('status', returnFn ?? base.status),
    queueList: wrap('queueList', returnFn ?? base.queueList),
    completions: wrap('completions', returnFn ?? base.completions),
    serverStatus: wrap('serverStatus', returnFn ?? base.serverStatus),
    sandboxStatus: wrap('sandboxStatus', returnFn ?? base.sandboxStatus),
  };
  stubs._calls = calls;
  return stubs;
}

// ── Test 1: Shape conformance with buildSystemPrompt ─────────────────────

test('assembled context passes through buildSystemPrompt without throwing', async () => {
  const assembled = await assembleContext(STUB_CONFIG, {
    ...BASE_OPTIONS,
    _bindings: makeHappyStubs(),
  });

  let prompt;
  assert.doesNotThrow(() => { prompt = buildSystemPrompt(assembled); });
  assert.ok(typeof prompt === 'string' && prompt.length > 0, 'prompt must be a non-empty string');
  assert.ok(
    prompt.includes('## Current Orbit State (capturedAt:'),
    'prompt must contain Current Orbit State header with capturedAt',
  );
  assert.ok(prompt.includes('orbit'), 'prompt must contain the active project slug');
});

// ── Test 2: Top-level capturedAt ──────────────────────────────────────────

test('top-level capturedAt is set and parses as a valid ISO timestamp', async () => {
  const assembled = await assembleContext(STUB_CONFIG, {
    ...BASE_OPTIONS,
    _bindings: makeHappyStubs(),
  });

  assert.ok(typeof assembled.capturedAt === 'string', 'capturedAt must be a string');
  assert.ok(!isNaN(Date.parse(assembled.capturedAt)), 'capturedAt must be a valid ISO timestamp');
});

// ── Test 3: Per-section capturedAt ────────────────────────────────────────

test('every section carries its own capturedAt', async () => {
  const assembled = await assembleContext(STUB_CONFIG, {
    ...BASE_OPTIONS,
    _bindings: makeHappyStubs(),
  });

  const sections = ['queueState', 'recentCompletions', 'serverStatus', 'sandboxState', 'runningSessions'];
  for (const name of sections) {
    assert.ok(
      typeof assembled[name]?.capturedAt === 'string',
      `${name}.capturedAt must be a string`,
    );
    assert.ok(
      !isNaN(Date.parse(assembled[name].capturedAt)),
      `${name}.capturedAt must be a valid ISO timestamp`,
    );
  }
});

// ── Test 4: runningSessions derives capturedAt from queueState ────────────

test('runningSessions.capturedAt === queueState.capturedAt', async () => {
  const assembled = await assembleContext(STUB_CONFIG, {
    ...BASE_OPTIONS,
    _bindings: makeHappyStubs(),
  });

  assert.strictEqual(
    assembled.runningSessions.capturedAt,
    assembled.queueState.capturedAt,
    'runningSessions must share queueState capturedAt — it is a derived section',
  );
});

// ── Test 5: failed_* envelope becomes unavailable: true section ───────────

test('failed binding envelope becomes unavailable: true section with reason carried through', async () => {
  const assembled = await assembleContext(STUB_CONFIG, {
    ...BASE_OPTIONS,
    _bindings: makeHappyStubs({
      serverStatus: async () => failedRecoverable('boom', 'server unreachable'),
    }),
  });

  assert.strictEqual(assembled.serverStatus.unavailable, true);
  assert.strictEqual(assembled.serverStatus.reason, 'boom');
  assert.ok(
    typeof assembled.serverStatus.capturedAt === 'string',
    'unavailable section must still carry capturedAt',
  );
});

// ── Test 6: activeProjectSlug: null skip behaviour ────────────────────────

test('null activeProjectSlug produces correct skip behaviour — no per-project binding called', async () => {
  const spies = makeSpyStubs();
  const assembled = await assembleContext(STUB_CONFIG, {
    activeProjectSlug: null,
    conversationId: 'c1',
    turnId: 't1',
    _bindings: spies,
  });

  assert.strictEqual(assembled.activeProject, null, 'activeProject must be null');

  assert.strictEqual(assembled.queueState.unavailable, true);
  assert.strictEqual(assembled.queueState.reason, 'no active project');

  assert.strictEqual(assembled.recentCompletions.unavailable, true);
  assert.strictEqual(assembled.recentCompletions.reason, 'no active project');

  assert.strictEqual(assembled.serverStatus.unavailable, true);
  assert.strictEqual(assembled.serverStatus.reason, 'no active project');

  assert.strictEqual(assembled.sandboxState.unavailable, true);
  assert.strictEqual(assembled.sandboxState.reason, 'no active project');

  assert.deepEqual(assembled.runningSessions.entries, []);
  assert.strictEqual(
    assembled.runningSessions.capturedAt,
    assembled.queueState.capturedAt,
    'runningSessions.capturedAt must match queueState.capturedAt even when null',
  );

  // Verify zero per-project binding calls
  const calls = spies._calls;
  assert.strictEqual(calls.status.length, 0, 'status binding must not be called when slug is null');
  assert.strictEqual(calls.queueList.length, 0, 'queueList must not be called when slug is null');
  assert.strictEqual(calls.completions.length, 0, 'completions must not be called when slug is null');
  assert.strictEqual(calls.serverStatus.length, 0, 'serverStatus must not be called when slug is null');
  assert.strictEqual(calls.sandboxStatus.length, 0, 'sandboxStatus must not be called when slug is null');
});

// ── Test 7: Parallelism (deterministic, no wall-clock assertions) ─────────

test('all 5 binding calls are dispatched in parallel (start times within 5ms)', async () => {
  const startTimes = [];

  const makeTimingStub = (returnFn) => async (config, params, ctx) => {
    startTimes.push(Date.now());
    // Small artificial delay to prove parallelism (would serialize if sequential)
    await new Promise(r => setTimeout(r, 10));
    return returnFn(config, params, ctx);
  };

  const base = makeHappyStubs();
  const timingStubs = {
    status: makeTimingStub(base.status),
    queueList: makeTimingStub(base.queueList),
    completions: makeTimingStub(base.completions),
    serverStatus: makeTimingStub(base.serverStatus),
    sandboxStatus: makeTimingStub(base.sandboxStatus),
  };

  await assembleContext(STUB_CONFIG, {
    ...BASE_OPTIONS,
    _bindings: timingStubs,
  });

  assert.strictEqual(startTimes.length, 5, 'all 5 bindings must be invoked');

  const min = Math.min(...startTimes);
  const max = Math.max(...startTimes);
  assert.ok(
    max - min <= 5,
    `All 5 start times must be within 5ms of each other. Spread was ${max - min}ms`,
  );
});

// ── Test 8: conversationId and turnId flow to every binding ──────────────

test('conversationId and turnId are threaded through to every binding ctx', async () => {
  const capturedCtxs = [];
  const capturingStub = (base) => async (config, params, ctx) => {
    capturedCtxs.push(ctx);
    return base(config, params, ctx);
  };

  const base = makeHappyStubs();
  const stubs = {
    status: capturingStub(base.status),
    queueList: capturingStub(base.queueList),
    completions: capturingStub(base.completions),
    serverStatus: capturingStub(base.serverStatus),
    sandboxStatus: capturingStub(base.sandboxStatus),
  };

  await assembleContext(STUB_CONFIG, {
    activeProjectSlug: 'orbit',
    conversationId: 'c1',
    turnId: 't1',
    _bindings: stubs,
  });

  assert.strictEqual(capturedCtxs.length, 5, 'all 5 bindings must receive ctx');
  for (const ctx of capturedCtxs) {
    assert.strictEqual(ctx.conversationId, 'c1', 'conversationId must flow through');
    assert.strictEqual(ctx.turnId, 't1', 'turnId must flow through');
  }
});

// ── Test 9: Non-throwing on every binding failure ─────────────────────────

test('assembler never throws when every binding returns failedTerminal', async () => {
  let assembled;
  await assert.doesNotReject(async () => {
    assembled = await assembleContext(STUB_CONFIG, {
      ...BASE_OPTIONS,
      _bindings: makeAllFailStubs(),
    });
  });

  assert.strictEqual(assembled.activeProject, null, 'activeProject must be null when status fails');
  assert.strictEqual(assembled.queueState.unavailable, true);
  assert.strictEqual(assembled.recentCompletions.unavailable, true);
  assert.strictEqual(assembled.serverStatus.unavailable, true);
  assert.strictEqual(assembled.sandboxState.unavailable, true);
  assert.ok(typeof assembled.capturedAt === 'string', 'top-level capturedAt must still be set');
});

// ── Test 10: Missing conversationId throws TypeError ─────────────────────

test('missing conversationId throws TypeError before any binding is called', async () => {
  const spies = makeSpyStubs();
  let threw = false;
  let thrownError;

  try {
    await assembleContext(STUB_CONFIG, {
      activeProjectSlug: 'orbit',
      turnId: 't1',
      _bindings: spies,
    });
  } catch (err) {
    threw = true;
    thrownError = err;
  }

  assert.ok(threw, 'must throw when conversationId is absent');
  assert.ok(thrownError instanceof TypeError, 'error must be a TypeError');

  // No binding must have been called
  const calls = spies._calls;
  const total = Object.values(calls).reduce((sum, arr) => sum + arr.length, 0);
  assert.strictEqual(total, 0, 'no binding must be called when conversationId is missing');
});

// ── Test 11: Missing turnId throws TypeError ──────────────────────────────

test('missing turnId throws TypeError before any binding is called', async () => {
  const spies = makeSpyStubs();
  let threw = false;
  let thrownError;

  try {
    await assembleContext(STUB_CONFIG, {
      activeProjectSlug: 'orbit',
      conversationId: 'c1',
      _bindings: spies,
    });
  } catch (err) {
    threw = true;
    thrownError = err;
  }

  assert.ok(threw, 'must throw when turnId is absent');
  assert.ok(thrownError instanceof TypeError, 'error must be a TypeError');

  const calls = spies._calls;
  const total = Object.values(calls).reduce((sum, arr) => sum + arr.length, 0);
  assert.strictEqual(total, 0, 'no binding must be called when turnId is missing');
});

// ── Test 12: Empty-string IDs throw TypeError ─────────────────────────────

test('empty-string conversationId throws TypeError', async () => {
  await assert.rejects(
    () => assembleContext(STUB_CONFIG, { ...BASE_OPTIONS, conversationId: '', _bindings: makeHappyStubs() }),
    TypeError,
  );
});

test('empty-string turnId throws TypeError', async () => {
  await assert.rejects(
    () => assembleContext(STUB_CONFIG, { ...BASE_OPTIONS, turnId: '', _bindings: makeHappyStubs() }),
    TypeError,
  );
});

// ── Test 13: completionsCount override ────────────────────────────────────

test('completionsCount override is forwarded to completions binding', async () => {
  let capturedCount;
  const stubs = makeHappyStubs({
    completions: async (config, params) => {
      capturedCount = params.count;
      return okEnvelope({ showing: 0, entries: [] }, 'completions ok');
    },
  });

  await assembleContext(STUB_CONFIG, {
    ...BASE_OPTIONS,
    completionsCount: 50,
    _bindings: stubs,
  });
  assert.strictEqual(capturedCount, 50, 'completionsCount: 50 must be forwarded');
});

test('completionsCount defaults to 10 when not provided', async () => {
  let capturedCount;
  const stubs = makeHappyStubs({
    completions: async (config, params) => {
      capturedCount = params.count;
      return okEnvelope({ showing: 0, entries: [] }, 'completions ok');
    },
  });

  await assembleContext(STUB_CONFIG, {
    ...BASE_OPTIONS,
    _bindings: stubs,
  });
  assert.strictEqual(capturedCount, 10, 'default completionsCount must be 10');
});

test('injected completion snapshot follows History finish-time order', async () => {
  const historyRows = [
    { id: 22, prompt_number: '7100', status: 'completed', content: 'Prompt #7100 — history newest', completed_at: '2026-09-04T12:00:00Z' },
    { id: 21, prompt_number: '7099', status: 'completed', content: 'Prompt #7099 — history older', completed_at: '2026-09-04T11:00:00Z' },
  ];
  const assembled = await assembleContext(STUB_CONFIG, {
    ...BASE_OPTIONS,
    completionsCount: 5,
    _bindings: makeHappyStubs({
      completions: async () => okEnvelope({
        entries: buildRecentCompletionSnapshot(historyRows, 5),
      }, 'queue history completions'),
    }),
  });
  assert.deepEqual(assembled.recentCompletions.entries.map(entry => entry.number), ['7100', '7099']);
  assert.deepEqual(assembled.recentCompletions.entries.map(entry => entry.title), ['history newest', 'history older']);
});
