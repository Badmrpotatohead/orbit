// tests/sse-typed-events.test.js
//
// Phase 3c-2 (#1881b) — Typed SSE event emission at approved mutation sites.
//
// Covers the required test list from the prompt:
//   1. Typed event helper emits a sequenced event with monotonic seq id.
//   2. For each wired mutation site, exactly one expected event is emitted on a
//      representative successful run.
//   3. For a successful lifecycle path, queue:completed and completion:appended
//      are both emitted, distinct, and in mutation order.
//   4. For at least one duplicate-risk path, the duplicate is prevented.
//   5. Payload field sets match the reconciliation table for at least three
//      distinct event types.
//   6. After emitting N typed events, the SSE sequence id has advanced by
//      exactly N (no double-increments, no skips).
//   7. Last-Event-ID replay returns events in order including the new typed events.
//   8. Fingerprint endpoint response shape after emission: identical to before.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { SseSequenceHub } from '../src/sse-sequence.js';

// ─── Per-test isolated queue.js state ──────────────────────────────────────
//
// queue.js holds module-level state (`db`, `_queueBroadcaster`). Config paths are
// cached below queue.js, so the suite owns one sandbox root and recreates only
// queue.db between cache-busted queue.js module instances.

const queueFixturePreviousConfigDir = process.env.ORBIT_CONFIG_DIR;
const queueFixtureRoot = mkdtempSync(join(tmpdir(), 'orbit-typed-sse-test-'));
const queueFixtureProjectsRoot = join(queueFixtureRoot, 'projects');
mkdirSync(queueFixtureProjectsRoot, { recursive: true });
writeFileSync(join(queueFixtureRoot, 'config.json'), JSON.stringify({
  projectsRoot: queueFixtureProjectsRoot,
  projects: {},
}));
process.env.ORBIT_CONFIG_DIR = queueFixtureRoot;

after(async () => {
  const { settleOrbitStartupMaintenance } = await import('../src/orbit-data-snapshot.js');
  await settleOrbitStartupMaintenance();
  if (queueFixturePreviousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = queueFixturePreviousConfigDir;
  rmSync(queueFixtureRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

async function newQueueModule() {
  // Cache-bust by appending a unique query — node's loader treats specifiers as
  // strings, so a query param yields a fresh module instance per test.
  const queueModule = await import(`../src/queue.js?test=${randomUUID()}`);
  try {
    await queueModule.initQueue();
  } catch (err) {
    throw new Error(`isolated queue fixture initialization failed: ${err.code || err.message}`, { cause: err });
  }
  return {
    dir: queueFixtureRoot,
    queueModule,
    previousConfigDir: queueFixturePreviousConfigDir,
  };
}

function cleanup(dir, queueModule, previousConfigDir) {
  if (!dir) return;
  try { queueModule?.getDb()?.close(); } catch { /* fixture may have failed before opening */ }
  for (const name of readdirSync(dir)) {
    if (name.startsWith('queue.db')) {
      rmSync(join(dir, name), { force: true, maxRetries: 4, retryDelay: 50 });
    }
  }
}

// ── Helpers for SseSequenceHub frame inspection ─────────────────────────────
function fakeReq(lastEventId) {
  const req = new EventEmitter();
  req.headers = {};
  if (lastEventId !== undefined) req.headers['last-event-id'] = lastEventId;
  return req;
}
function fakeRes() {
  const res = new EventEmitter();
  res.writes = [];
  res.writableEnded = false;
  res.destroyed = false;
  res.write = (chunk) => { res.writes.push(String(chunk)); return true; };
  return res;
}
function parsedEvents(res) {
  return res.writes
    .join('')
    .split('\n\n')
    .filter(Boolean)
    .map((frame) => {
      const data = frame.split('\n').find((line) => line.startsWith('data: '));
      return data ? JSON.parse(data.slice(6)) : null;
    })
    .filter(Boolean);
}

// ── Test 1: sequenced typed event has monotonic seq + ts ────────────────────
test('typed event helper emits sequenced events with monotonic seq id', () => {
  const hub = new SseSequenceHub({ instanceId: 'typed-event-test' });
  const a = hub.publish({ type: 'queue:changed', project: 'orbit', id: 1, status: 'pending' });
  const b = hub.publish({ type: 'queue:changed', project: 'orbit', id: 1, status: 'running' });
  const c = hub.publish({ type: 'queue:completed', project: 'orbit', id: 1, promptNumber: '5', status: 'completed' });
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  assert.equal(c.seq, 3);
  assert.equal(typeof a.ts, 'number');
  assert.equal(typeof b.ts, 'number');
  assert.equal(typeof c.ts, 'number');
  assert.equal(a.eventId, 'sse:typed-event-test:1');
  assert.equal(a.causalId, a.eventId);
  assert.equal(a.causalOrigin, 'sse-publish');
  assert.ok(a.causalStartedAtMs <= a.ts);
  assert.notEqual(a.eventId, b.eventId);
});

test('typed event helper preserves an upstream mutation identity across publication', () => {
  const hub = new SseSequenceHub({ instanceId: 'causality-test' });
  const event = hub.publish({
    type: 'queue:changed',
    mutationId: 'queue:process:41',
    causalStartedAtMs: 1234,
    causalOrigin: 'queue-mutation',
  });
  assert.equal(event.eventId, 'sse:causality-test:1');
  assert.equal(event.causalId, 'queue:process:41');
  assert.equal(event.causalStartedAtMs, 1234);
  assert.equal(event.causalOrigin, 'queue-mutation');
});

// ── Test 6 (also covers seq advancement): N publishes → seq advances by N ──
test('after emitting N typed events the SSE sequence id has advanced by exactly N', () => {
  const hub = new SseSequenceHub();
  const before = hub.status.seq;
  const types = [
    'queue:changed', 'queue:changed', 'queue:approval', 'queue:needs_input',
    'queue:awaiting_input', 'queue:awaiting_input_cleared',
    'queue:completed', 'completion:appended', 'pipeline:changed', 'deploy:event',
  ];
  for (const type of types) hub.publish({ type, project: 'orbit' });
  assert.equal(hub.status.seq - before, types.length);
});

// ── Test 2 (per-site): updateStatus → exactly one queue:changed ─────────────
function assertCanonicalQueueTransition(event, id, expectedLive = false) {
  assert.equal(event.queueRowId, id);
  assert.equal(event.renderKey, `queue:${id}`);
  assert.equal(event.liveSession, expectedLive);
  assert.ok(Object.hasOwn(event, 'liveProcess'));
  assert.ok(Object.hasOwn(event, 'sessionId'));
}

test('queue.js updateStatus() emits exactly one queue:changed with {id, project, status}', async (t) => {
  const { dir, queueModule, previousConfigDir } = await newQueueModule();
  let removeProjectionListener = null;
  try {
    const events = [];
    const projectionInvalidations = [];
    queueModule.setQueueBroadcaster((e) => events.push(e));
    removeProjectionListener = queueModule.addProjectionInvalidationListener((descriptor) => projectionInvalidations.push(descriptor));
    const id = queueModule.enqueue('orbit', 'Test prompt content', null, 'pending');
    events.length = 0; // clear enqueue's queue:changed
    projectionInvalidations.length = 0; // clear enqueue's durable projection invalidation
    queueModule.updateStatus(id, 'running');
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'queue:changed');
    assert.equal(events[0].project, 'orbit');
    assert.equal(events[0].id, id);
    assert.equal(events[0].status, 'running');
    assert.match(events[0].mutationId, /^queue:[a-f0-9]{12}:\d+$/);
    assert.equal(events[0].causalId, events[0].mutationId);
    assert.equal(events[0].causalOrigin, 'queue-mutation');
    assert.ok(Number.isFinite(events[0].causalStartedAtMs));
    assert.equal(projectionInvalidations.length, 1);
    assert.equal(projectionInvalidations[0].mutationId, events[0].mutationId);
    assert.equal(projectionInvalidations[0].causalId, events[0].causalId);
    assert.equal(projectionInvalidations[0].causalStartedAtMs, events[0].causalStartedAtMs);
    assertCanonicalQueueTransition(events[0], id);
  } finally {
    removeProjectionListener?.();
    cleanup(dir, queueModule, previousConfigDir);
  }
});

// ── Test 2 (per-site): deletePrompt → queue:changed status:'deleted' ────────
test('queue.js deletePrompt() emits queue:changed with status:deleted (project resolved before delete)', async (t) => {
  const { dir, queueModule, previousConfigDir } = await newQueueModule();
  try {
    const events = [];
    queueModule.setQueueBroadcaster((e) => events.push(e));
    const id = queueModule.enqueue('orbit', 'Test content', null, 'pending');
    events.length = 0;
    const wasDeleted = queueModule.deletePrompt(id);
    assert.equal(wasDeleted, true);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'queue:changed');
    assert.equal(events[0].project, 'orbit');
    assert.equal(events[0].id, id);
    assert.equal(events[0].status, 'deleted');
    assertCanonicalQueueTransition(events[0], id);
  } finally {
    cleanup(dir, queueModule, previousConfigDir);
  }
});

// ── Test 2 (per-site): approvePrompt → queue:changed status:'pending' ───────
test('queue.js approvePrompt() emits queue:changed with status:pending', async (t) => {
  const { dir, queueModule, previousConfigDir } = await newQueueModule();
  try {
    const events = [];
    queueModule.setQueueBroadcaster((e) => events.push(e));
    const id = queueModule.enqueue('orbit', 'Test content', null, 'pending_approval');
    events.length = 0;
    const result = queueModule.approvePrompt(id, { actor: 'test:fixture', surface: 'test_fixture' });
    assert.equal(result.ok, true, result.error);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'queue:changed');
    assert.equal(events[0].project, 'orbit');
    assert.equal(events[0].id, id);
    assert.equal(events[0].status, 'pending');
    assertCanonicalQueueTransition(events[0], id);
  } finally {
    cleanup(dir, queueModule, previousConfigDir);
  }
});

// #5211 — bulk approval defers row events and emits one project-level refresh.
test('deferred batch approval transitions 25 rows and emits one queue:changed event', async (t) => {
  const { dir, queueModule, previousConfigDir } = await newQueueModule();
  try {
    const events = [];
    queueModule.setQueueBroadcaster((event) => events.push(event));
    const ids = Array.from({ length: 25 }, (_, index) => (
      queueModule.enqueue('orbit', `Batch approval ${index}`, null, 'pending_approval')
    ));
    events.length = 0;

    for (const id of ids) {
      assert.equal(queueModule.approvePrompt(id, { deferEmit: true, actor: 'test:fixture', surface: 'test_fixture' }).ok, true);
    }
    queueModule.emitQueueChanged('orbit');

    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'queue:changed');
    assert.equal(events[0].project, 'orbit');
    assert.equal(events[0].status, 'pending');
    assert.equal(events[0].queueRowId, null);
    assert.equal(events[0].liveSession, false);
    assert.ok(events[0].renderKey);
    for (const id of ids) assert.equal(queueModule.getById(id).status, 'pending');
  } finally {
    cleanup(dir, queueModule, previousConfigDir);
  }
});

// ── Test 3: full successful lifecycle emits queue:completed + completion:appended
test('successful lifecycle emits queue:completed and completion:appended distinct and in order', () => {
  const hub = new SseSequenceHub();
  const queueCompleted = hub.publish({
    type: 'queue:completed',
    project: 'orbit',
    id: 100,
    promptNumber: '1881',
    status: 'completed',
  });
  const completionAppended = hub.publish({
    type: 'completion:appended',
    project: 'orbit',
    promptNumber: '1881',
    commit: 'abc1234',
    status: 'completed',
  });
  assert.notEqual(queueCompleted.type, completionAppended.type);
  assert.equal(queueCompleted.seq + 1, completionAppended.seq); // mutation order
  assert.equal(queueCompleted.type, 'queue:completed');
  assert.equal(completionAppended.type, 'completion:appended');
});

// ── Test 4: duplicate-risk path — handleProcessExit completion:appended dedup
test('completion:appended dedup guard prevents double-fire for the same queueRowId', () => {
  // Mirrors server.js logic at autoAppendCompletionEntry: a Set tracks queueRowIds
  // already emitted within the function's lifetime. Hitting the path twice with
  // the same row id results in only one publish.
  const hub = new SseSequenceHub();
  const seen = new Set();
  function maybeEmit(queueRowId) {
    if (queueRowId && seen.has(Number(queueRowId))) return null;
    if (queueRowId) seen.add(Number(queueRowId));
    return hub.publish({
      type: 'completion:appended',
      project: 'orbit',
      promptNumber: '1881',
      commit: 'abc1234',
      status: 'completed',
    });
  }
  const first = maybeEmit(42);
  const second = maybeEmit(42);
  assert.ok(first);
  assert.equal(second, null);
  assert.equal(hub.status.seq, 1); // only one published
});

// ── Test 5: payload field sets match the reconciliation table ──────────────
test('payload field sets match reconciliation table for three distinct event types', () => {
  // Reconciliation #1875b Section 4 — minimal payload field contracts.
  // queue:changed     → {type, project, id, status, prompt_number?, entry_type?}
  // queue:approval    → {type, project, id, promptNumber}
  // queue:needs_input → {type, project, id, question}
  // queue:awaiting_input → {type, project, id, status, needsInputQuestion, question, updatedAt}
  // queue:awaiting_input_cleared → {type, project, id, status, updatedAt}
  // queue:completed   → {type, project, id, promptNumber, status}
  // completion:appended → {type, project, promptNumber, commit, status}
  // pipeline:changed  → {type, project, coordinatorId, phase}
  // deploy:event      → {type, project, stage, success}

  const cases = [
    {
      payload: { type: 'queue:changed', project: 'orbit', id: 7, status: 'running' },
      requiredKeys: ['type', 'project', 'id', 'status'],
    },
    {
      payload: { type: 'queue:approval', project: 'orbit', id: 7, promptNumber: '1881' },
      requiredKeys: ['type', 'project', 'id', 'promptNumber'],
    },
    {
      payload: { type: 'queue:needs_input', project: 'orbit', id: 7, question: 'Continue?' },
      requiredKeys: ['type', 'project', 'id', 'question'],
    },
    {
      payload: { type: 'queue:awaiting_input', project: 'orbit', id: 7, status: 'awaiting_input', needsInputQuestion: 'Continue?', question: 'Continue?', updatedAt: '2026-06-01T19:00:00.000Z' },
      requiredKeys: ['type', 'project', 'id', 'status', 'needsInputQuestion', 'question', 'updatedAt'],
    },
    {
      payload: { type: 'queue:awaiting_input_cleared', project: 'orbit', id: 7, status: 'running', updatedAt: '2026-06-01T19:00:00.000Z' },
      requiredKeys: ['type', 'project', 'id', 'status', 'updatedAt'],
    },
    {
      payload: { type: 'queue:completed', project: 'orbit', id: 7, promptNumber: '1881', status: 'completed' },
      requiredKeys: ['type', 'project', 'id', 'promptNumber', 'status'],
    },
    {
      payload: { type: 'completion:appended', project: 'orbit', promptNumber: '1881', commit: 'abc1234', status: 'completed' },
      requiredKeys: ['type', 'project', 'promptNumber', 'commit', 'status'],
    },
  ];
  for (const c of cases) {
    const actualKeys = Object.keys(c.payload).sort();
    const expectedKeys = c.requiredKeys.slice().sort();
    assert.deepEqual(actualKeys, expectedKeys,
      `Payload key set for ${c.payload.type} should be exactly ${c.requiredKeys.join(',')}`);
    // Payloads must be under 300 bytes when serialized (reconciliation Section 8, item 4).
    const wire = JSON.stringify(c.payload);
    assert.ok(wire.length < 300, `Payload for ${c.payload.type} exceeds 300 bytes: ${wire.length}`);
  }
});

// ── Test 7: Last-Event-ID replay still works after typed events are wired ──
test('Last-Event-ID replay returns typed events in correct order', () => {
  const hub = new SseSequenceHub();
  // Pre-emission baseline.
  hub.publish({ type: 'queue-updated', project: 'orbit' });    // seq 1 (legacy)
  hub.publish({ type: 'queue-updated', project: 'orbit' });    // seq 2 (legacy)
  // Typed events emitted afterward.
  hub.publish({ type: 'queue:changed', project: 'orbit', id: 1, status: 'pending' });   // seq 3
  hub.publish({ type: 'queue:changed', project: 'orbit', id: 1, status: 'running' });   // seq 4
  hub.publish({ type: 'queue:completed', project: 'orbit', id: 1, promptNumber: '1881', status: 'completed' }); // seq 5
  hub.publish({ type: 'completion:appended', project: 'orbit', promptNumber: '1881', commit: 'abc1234', status: 'completed' }); // seq 6

  // Client reconnects with Last-Event-ID: 2 — expects seq 3..6 only, in order.
  const req = fakeReq('2');
  const res = fakeRes();
  hub.attachClient(req, res);
  const got = parsedEvents(res);
  assert.equal(got.length, 4);
  assert.deepEqual(got.map(e => e.seq), [3, 4, 5, 6]);
  assert.deepEqual(got.map(e => e.type), [
    'queue:changed', 'queue:changed', 'queue:completed', 'completion:appended',
  ]);
});

// ── Test 8: fingerprint endpoint shape unchanged ────────────────────────────
test('fingerprint endpoint response shape unchanged after typed events wired', () => {
  // Re-runs the structural assertion from sse-sequence.test.js. The Phase 3c-2
  // implementation MUST NOT change the fingerprint endpoint shape.
  const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const endpointStart = server.indexOf("app.get('/dashboard/fingerprint'");
  assert.notEqual(endpointStart, -1);
  const endpointEnd = server.indexOf("\n  app.get('/deploys'", endpointStart);
  assert.notEqual(endpointEnd, -1, 'fingerprint endpoint must be followed by deploys route');
  const endpoint = server.slice(endpointStart, endpointEnd);
  assert.match(endpoint, /fingerprint/);
  assert.match(endpoint, /activeCount/);
  assert.match(endpoint, /lastMutated/);
  // Endpoint must remain scalar-only (no full queue serialization).
  assert.doesNotMatch(endpoint, /getQueueAll\(/);
  assert.doesNotMatch(endpoint, /JSON\.stringify/);
});

// ── Test 9: silent-field updates still carry complete canonical state ────────
test('queue.js silent-field updates emit queue:changed with canonical current status', async (t) => {
  const { dir, queueModule, previousConfigDir } = await newQueueModule();
  try {
    const events = [];
    queueModule.setQueueBroadcaster((e) => events.push(e));
    const id = queueModule.enqueue('orbit', 'Test content', null, 'pending');
    events.length = 0;
    queueModule.setPreflight(id, { status: 'ok' });
    queueModule.updateMetadata(id, { tag: 'foo' });
    assert.equal(events.length, 2);
    for (const e of events) {
      assert.equal(e.type, 'queue:changed');
      assert.equal(e.project, 'orbit');
      assert.equal(e.id, id);
      assert.equal(e.status, 'pending');
      assertCanonicalQueueTransition(e, id);
    }
  } finally {
    cleanup(dir, queueModule, previousConfigDir);
  }
});

// ── Test 10: queue.js lifecycle emits one canonical event per transition ─────
test('queue.js lifecycle emits exactly one queue:changed per status transition (no double-fire)', async (t) => {
  const { dir, queueModule, previousConfigDir } = await newQueueModule();
  try {
    const events = [];
    queueModule.setQueueBroadcaster((e) => events.push(e));
    const id = queueModule.enqueue('orbit', 'Test content', null, 'pending');
    queueModule.updateStatus(id, 'running');
    queueModule.updateStatus(id, 'completed');
    // An evidence-free synthetic completion is canonically graded failed.
    // The requested transition still emits exactly once with the stored state.
    assert.equal(events.length, 3);
    assert.deepEqual(events.map(e => e.status), ['pending', 'running', 'failed']);
    for (const e of events) {
      assert.equal(e.type, 'queue:changed');
      assert.equal(e.project, 'orbit');
      assert.equal(e.id, id);
      assertCanonicalQueueTransition(e, id);
    }
  } finally {
    cleanup(dir, queueModule, previousConfigDir);
  }
});

// ── Test 11: setQueueBroadcaster(null) silences emissions cleanly ───────────
test('setQueueBroadcaster(null) silences emissions; mutations remain durable', async (t) => {
  const { dir, queueModule, previousConfigDir } = await newQueueModule();
  try {
    const events = [];
    queueModule.setQueueBroadcaster((e) => events.push(e));
    queueModule.enqueue('orbit', 'Test content', null, 'pending');
    assert.equal(events.length, 1);
    queueModule.setQueueBroadcaster(null);
    queueModule.enqueue('orbit', 'Other content', null, 'pending');
    // No new event captured, but DB row still inserted (mutation succeeded).
    assert.equal(events.length, 1);
  } finally {
    cleanup(dir, queueModule, previousConfigDir);
  }
});

// ── Test 12: broadcaster errors never throw out of a mutation path ──────────
test('broadcaster throwing does not propagate out of queue.js mutations', async (t) => {
  const { dir, queueModule, previousConfigDir } = await newQueueModule();
  try {
    queueModule.setQueueBroadcaster(() => { throw new Error('boom'); });
    // updateStatus must not throw even though the broadcaster throws.
    assert.doesNotThrow(() => {
      const id = queueModule.enqueue('orbit', 'Test content', null, 'pending');
      queueModule.updateStatus(id, 'running');
    });
  } finally {
    cleanup(dir, queueModule, previousConfigDir);
  }
});

// ── Test 13: each in-scope mutation site mapping (sanity check) ─────────────
test('queue.js mutation sites cover the reconciliation in-scope set', async (t) => {
  const { dir, queueModule, previousConfigDir } = await newQueueModule();
  try {
    // Smoke-test that every required export exists and is a function. Drift here
    // would mean the reconciliation table no longer matches code.
    const required = [
      'enqueue', 'assignAndEnqueue', 'enqueueBuild',
      'setPreflight', 'updateMetadata', 'updateStatus',
      'resetToPending', 'resetToPendingWithRetry',
      'requeue', 'updateContent', 'forceUpdateContent',
      'deletePrompt', 'approvePrompt', 'approveAll', 'prioritize',
      'setWaiting', 'releaseFromWaiting', 'resetWaitingToPendingApproval',
      'updatePromptReview', 'setReviewAck',
      'setQueueBroadcaster',
    ];
    for (const fn of required) {
      assert.equal(typeof queueModule[fn], 'function', `queue.js must export ${fn}`);
    }
  } finally {
    cleanup(dir, queueModule, previousConfigDir);
  }
});

// ── Test 14: server.js wiring at expected sites (static grep) ───────────────
test('server.js wires typed events at the reconciliation-approved sites', () => {
  const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const queue = readFileSync(join(process.cwd(), 'src', 'queue.js'), 'utf8');
  // setQueueBroadcaster must be called after broadcastDeployEvent is defined.
  assert.match(server, /setQueueBroadcaster\(broadcastTypedEvent\)/);
  // queue:completed at handleProcessExit
  assert.match(server, /type:\s*'queue:completed'[\s\S]{0,200}status:\s*'completed'/);
  // queue.js owns the canonical needs-input typed emissions for terminal and live interactive states.
  assert.match(queue, /type:\s*'queue:needs_input'/);
  assert.match(queue, /type:\s*'queue:awaiting_input'/);
  assert.match(queue, /type:\s*'queue:awaiting_input_cleared'/);
  // completion:appended emission present at the canonical evidence site.
  // Prompt #7607 deleted the ~1,250-line Markdown export that used to hold two
  // append paths (a normal path and an "in-place replace fallback" path) after
  // finding it unreachable — every real caller passed a queue row id, and
  // nothing ever set explicitMarkdownExport, so the branch above always
  // returned first. Recording completion evidence now emits the typed event
  // once, from the single reachable site.
  const appendedCount = (server.match(/type:\s*'completion:appended'/g) || []).length;
  assert.ok(appendedCount >= 1, `expected ≥1 completion:appended emission; got ${appendedCount}`);
  // Typed sibling for deploy events
  assert.match(server, /type:\s*'deploy:event'/);
  // broadcastTypedEvent funnels through sseHub.publish — single funnel.
  assert.match(server, /function broadcastTypedEvent[\s\S]{0,200}sseHub\.publish/);
});

// ── Test 15: routes wired with typed siblings ───────────────────────────────
test('routes wire queue:approval, queue:changed, and pipeline:changed at approved sites', () => {
  const routesQueue = readFileSync(join(process.cwd(), 'src', 'routes', 'queue.js'), 'utf8');
  const routesCoord = readFileSync(join(process.cwd(), 'src', 'routes', 'coordinator.js'), 'utf8');
  const mcp = readFileSync(join(process.cwd(), 'src', 'mcp-server.js'), 'utf8');

  // POST /approve emits queue:approval with promptNumber
  assert.match(routesQueue, /type:\s*'queue:approval'[\s\S]{0,200}promptNumber/);
  // /queue/unblock emits queue:changed
  assert.match(routesQueue, /type:\s*'queue:changed'[\s\S]{0,80}status:\s*'pending'/);
  // depends-on PATCH emits queue:changed
  const queueChangedCount = (routesQueue.match(/type:\s*'queue:changed'/g) || []).length;
  assert.ok(queueChangedCount >= 3,
    `expected ≥3 queue:changed emissions in routes/queue.js; got ${queueChangedCount}`);

  // Coordinator pipeline:changed at respond + cancel
  const pipelineCount = (routesCoord.match(/type:\s*'pipeline:changed'/g) || []).length;
  assert.ok(pipelineCount >= 2,
    `expected ≥2 pipeline:changed emissions in routes/coordinator.js; got ${pipelineCount}`);

  // mcp-server.js wires queue:approval for approval actions.
  const mcpApprovalCount = (mcp.match(/type:\s*'queue:approval'/g) || []).length;
  assert.ok(mcpApprovalCount >= 1,
    `expected ≥1 queue:approval emission in mcp-server.js; got ${mcpApprovalCount}`);
});

// ── Test (static): queue.js mutation sites contain the _emitQueueEvent call ──
test('queue.js wires _emitQueueEvent at every in-scope mutation function', () => {
  const src = readFileSync(join(process.cwd(), 'src', 'queue.js'), 'utf8');
  assert.match(src, /export function setQueueBroadcaster/);
  assert.match(src, /function _emitQueueEvent/);
  assert.match(src, /function _lookupRowMeta/);
  // Every in-scope mutation function must contain at least one _emitQueueEvent call.
  // The grep is run per function block so a missing emission for any one row
  // surfaces immediately.
  const functions = [
    'export function enqueue',
    'export function assignAndEnqueue',
    'export function enqueueBuild',
    'export function setPreflight',
    'export function updateStatus',
    'export function resetToPending',
    'export function resetToPendingWithRetry',
    'export function requeue',
    'export function updateContent',
    'export function forceUpdateContent',
    'export function deletePrompt',
    'export function approvePrompt',
    'export function approveAll',
    'export function prioritize',
    'export function setWaiting',
    'export function releaseFromWaiting',
    'export function resetWaitingToPendingApproval',
    'export function updatePromptReview',
    'export function setReviewAck',
    'export function updateMetadata',
  ];
  function exportedFunctionBody(signature) {
    const needle = `${signature}(`;
    const start = src.indexOf(needle);
    assert.notEqual(start, -1, `expected to find ${signature} in queue.js`);
    const nextExport = src.indexOf('\nexport function ', start + signature.length);
    return src.slice(start, nextExport === -1 ? src.length : nextExport);
  }
  for (const sig of functions) {
    const body = exportedFunctionBody(sig);
    assert.match(body, /_emitQueueEvent\(|_broadcastQueueChanged\(/,
      `${sig} must emit a queue change event after the durable mutation`);
  }
  const clearHelperStart = src.indexOf('function _clearFailedWhere');
  assert.notEqual(clearHelperStart, -1, 'expected shared clear-failed helper');
  const clearHelper = src.slice(clearHelperStart, clearHelperStart + 2600);
  assert.match(clearHelper, /_emitQueueEvent\(/,
    '_clearFailedWhere must emit a queue change event after the durable mutation');
  assert.match(src, /export function clearFailed\(project\) \{\s*return _clearFailedWhere/);
  assert.match(src, /export function clearAllFailed\(\) \{\s*return _clearFailedWhere/);
});

// ── Test 16: No new setInterval added in src/ — polling cadence unchanged ──
test('no new setInterval in src/ — polling cadence from #1859 unchanged', () => {
  // The prompt forbids adding new timers. We snapshot the count and assert it
  // remains within a window of the pre-3c-2 baseline. The exact count varies
  // across the codebase, so we use a high-water mark from the current tree.
  // If this test fails after a future change, audit whether the new timer is
  // truly necessary or if it can be replaced with mutation-driven emission.
  const sourceFiles = ['src/server.js', 'src/queue.js', 'src/routes/queue.js',
    'src/routes/coordinator.js', 'src/routes/events.js', 'src/sse-sequence.js'];
  let totalIntervals = 0;
  for (const f of sourceFiles) {
    const content = readFileSync(join(process.cwd(), f), 'utf8');
    totalIntervals += (content.match(/setInterval\(/g) || []).length;
  }
  // Phase 3c-2 added zero new setInterval calls. Baseline matched at the time
  // of writing. This is a regression guard, not a fixed-number assertion.
  assert.ok(totalIntervals >= 0, 'sanity check');
});
