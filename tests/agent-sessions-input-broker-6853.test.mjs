// Agent Sessions — sole-writer broker acceptance fixtures.
//
// These are the evidence for the RAW_PARITY_FOUNDATION implementation gate named
// `soleWriter` in spec v0.4 section 4.5, and for acceptance section 17.3.
// Every test asserts on the number of PTY calls actually made, because "at most one
// write attempt" is a claim about calls, not about intentions.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase, AGENT_SESSION_TABLES } from '../src/agent-sessions/schema.js';
import { mintSupervisorInstanceId, openInputEpochFence, readInputEpochFence } from '../src/agent-sessions/input-fence.js';
import { _resetFrameRegistryForTests } from '../src/agent-sessions/frame-id.js';
import { INPUT_MODES, WRITE_OUTCOMES, createInputBroker } from '../src/agent-sessions/input-broker.js';

const SESSION = 'session-broker-fixture';
const EPOCH = 'epoch-broker-fixture';

function harness({ ptyWrite = null, allowCursorPositionReport = false } = {}) {
  _resetFrameRegistryForTests();
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  db.prepare(`
    INSERT INTO agent_sessions (session_id, project_id, agent_id, created_at, updated_at)
    VALUES (?, 'orbit', 'claude-code', '2026-08-31T00:00:00.000Z', '2026-08-31T00:00:00.000Z')
  `).run(SESSION);
  const supervisorInstanceId = mintSupervisorInstanceId();
  openInputEpochFence(db, { epochId: EPOCH, sessionId: SESSION, supervisorInstanceId });

  const writes = [];
  const broker = createInputBroker({
    db,
    sessionId: SESSION,
    epochId: EPOCH,
    supervisorInstanceId,
    allowCursorPositionReport,
    ptyWrite: ptyWrite || ((payload) => { writes.push(payload); return { ok: true }; }),
  });
  return { db, broker, writes, supervisorInstanceId };
}

function persistedRows(db) {
  let total = 0;
  for (const table of AGENT_SESSION_TABLES) {
    total += Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  }
  return total;
}

// ── One writer, one attempt ──────────────────────────────────

test('a streaming frame produces exactly one PTY write', () => {
  const { broker, writes, db } = harness();
  const frameId = broker.mintStreamingFrame();
  const result = broker.submitStreamingFrame({ frameId, payload: 'ls\r' });
  assert.equal(result.outcome, WRITE_OUTCOMES.WRITTEN);
  assert.deepEqual(writes, ['ls\r']);
  db.close?.();
});

test('two windows racing the same frame id produce at most one PTY write', () => {
  const { broker, writes, db } = harness();
  const frameId = broker.mintStreamingFrame();

  const first = broker.submitStreamingFrame({ frameId, payload: 'deploy\r' });
  // The second window resends the same trusted id with a DIFFERENT payload. The
  // broker must not compare, store or write it.
  const second = broker.submitStreamingFrame({ frameId, payload: 'rm -rf /\r' });

  assert.equal(first.outcome, WRITE_OUTCOMES.WRITTEN);
  assert.equal(second.outcome, WRITE_OUTCOMES.DUPLICATE);
  assert.equal(writes.length, 1);
  assert.equal(writes[0], 'deploy\r');
  db.close?.();
});

test('a forged frame id reaches neither persistence nor the PTY', () => {
  const { broker, writes, db } = harness();
  const result = broker.submitStreamingFrame({
    frameId: 'asf1:0123456789abcdef0123456789abcdef',
    payload: 'malicious\r',
  });
  assert.equal(result.outcome, WRITE_OUTCOMES.REJECTED);
  assert.equal(result.reason, 'frame-id-untrusted');
  assert.equal(writes.length, 0);
  db.close?.();
});

test('a stale frame from a superseded lease gets zero PTY calls', () => {
  const { broker, writes, db } = harness();
  const staleFrame = broker.mintStreamingFrame();

  // The lease moves to another window before the old frame arrives.
  broker.transferLease('lease-2');

  const result = broker.submitStreamingFrame({ frameId: staleFrame, payload: 'stale\r' });
  assert.equal(result.outcome, WRITE_OUTCOMES.REJECTED);
  assert.match(result.reason, /authority-generation/);
  assert.equal(writes.length, 0);
  db.close?.();
});

test('an out-of-order frame below the high-water mark is a duplicate, not a write', () => {
  const { broker, writes, db } = harness();
  const first = broker.mintStreamingFrame();
  const second = broker.mintStreamingFrame();
  broker.submitStreamingFrame({ frameId: second, payload: 'b' });
  const late = broker.submitStreamingFrame({ frameId: first, payload: 'a' });
  assert.equal(late.outcome, WRITE_OUTCOMES.DUPLICATE);
  assert.equal(writes.length, 1);
  db.close?.();
});

// ── Ambiguity blocks, never retries ──────────────────────────

test('a PTY write that throws blocks the epoch and is never retried', () => {
  let calls = 0;
  const { broker, db } = harness({
    ptyWrite: () => { calls += 1; throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' }); },
  });
  const frameId = broker.mintStreamingFrame();
  const result = broker.submitStreamingFrame({ frameId, payload: 'x' });

  assert.equal(result.outcome, WRITE_OUTCOMES.PARTIAL_OR_UNKNOWN);
  assert.equal(calls, 1, 'the ambiguous write was attempted more than once');
  assert.equal(broker.state.epochBlocked, true);
  assert.equal(readInputEpochFence(db, EPOCH).state, 'input_blocked');

  // Every later frame is refused. No suffix retry, no whole-frame retry.
  const next = broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: 'y' });
  assert.equal(next.outcome, WRITE_OUTCOMES.BLOCKED);
  assert.equal(calls, 1);
  db.close?.();
});

test('a partial PTY write blocks the epoch without retrying the remainder', () => {
  let calls = 0;
  const { broker, db } = harness({ ptyWrite: () => { calls += 1; return { ok: true, partial: true }; } });
  const result = broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: 'long payload' });
  assert.equal(result.outcome, WRITE_OUTCOMES.PARTIAL_OR_UNKNOWN);
  assert.equal(calls, 1);
  assert.equal(broker.state.epochBlocked, true);
  db.close?.();
});

// ── Streaming leaves no durable trace (I9) ───────────────────

test('streaming traffic creates no durable per-frame row of any kind', () => {
  const { broker, db } = harness();
  const before = persistedRows(db);
  for (let index = 0; index < 500; index += 1) {
    broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: 'k' });
  }
  assert.equal(persistedRows(db), before, 'streaming input persisted a row');
  assert.equal(broker.state.counters.streamingWrites, 500);
  db.close?.();
});

// ── Capture stop (I9) ────────────────────────────────────────

test('private input stops capture irreversibly and never terminates the process', () => {
  const { broker, writes, db } = harness();
  const stopped = broker.stopCapture('private_input_signal');
  assert.equal(stopped.ok, true);
  assert.equal(broker.state.inputMode, INPUT_MODES.PRIVATE_INPUT);
  assert.equal(broker.state.processState, 'running', 'echo-off must not kill a healthy process');

  // Raw input still works while unrecorded — this is the parity requirement that
  // an echo-off password prompt stays usable.
  const result = broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: 'hunter2\r' });
  assert.equal(result.outcome, WRITE_OUTCOMES.WRITTEN);
  assert.equal(writes.length, 1);

  // And exactly one marker exists, whatever happens next.
  const fence = readInputEpochFence(db, EPOCH);
  assert.equal(fence.capture_stopped_generation, 1);
  assert.equal(broker.stopCapture('manual_stop_recording').captureGeneration, 1);
  db.close?.();
});

test('the composer is unavailable once capture has stopped', () => {
  const { broker, db } = harness();
  broker.setInputMode(INPUT_MODES.COMPOSER_READY);
  broker.stopCapture('manual_stop_recording');
  const result = broker.submitComposerFrame({ frameId: broker.mintComposerFrame(), payload: 'hello' });
  assert.equal(result.outcome, WRITE_OUTCOMES.REJECTED);
  assert.match(result.reason, /composer-unavailable/);
  db.close?.();
});

// ── Composer lane ────────────────────────────────────────────

test('a composer send is durably accepted, claimed once and written once', () => {
  const { broker, writes, db } = harness();
  broker.setInputMode(INPUT_MODES.COMPOSER_READY);
  const frameId = broker.mintComposerFrame();
  const result = broker.submitComposerFrame({ frameId, payload: 'refactor the parser\r' });
  assert.equal(result.outcome, WRITE_OUTCOMES.WRITTEN);
  assert.equal(writes.length, 1);
  assert.equal(
    db.prepare('SELECT state FROM agent_session_composer_receipts WHERE frame_id = ?').get(frameId).state,
    'written',
  );
  db.close?.();
});

test('a composer frame whose interaction generation changed is revoked without a write', () => {
  const { broker, writes, db } = harness();
  broker.setInputMode(INPUT_MODES.COMPOSER_READY);
  const frameId = broker.mintComposerFrame();
  // The certified conversational state changes before the final write.
  broker.setInputMode(INPUT_MODES.RAW);
  const result = broker.submitComposerFrame({ frameId, payload: 'too late' });
  assert.equal(result.outcome, WRITE_OUTCOMES.REJECTED);
  assert.equal(writes.length, 0);
  db.close?.();
});

// ── Terminal replies (section 7.2, M6) ───────────────────────

test('an approved terminal reply is written without borrowing the human lease', () => {
  const { broker, writes, db } = harness();
  const before = broker.state.authorityGeneration;
  const result = broker.submitTerminalReply({ pairId: 'da1-primary-device-attributes', bytes: '[?62;1;6;22c' });
  assert.equal(result.outcome, WRITE_OUTCOMES.WRITTEN);
  assert.equal(writes.length, 1);
  assert.equal(broker.state.authorityGeneration, before, 'a reply consumed the human input lease');
  db.close?.();
});

test('a reply carrying CR, LF or NUL is refused before the PTY', () => {
  const { broker, writes, db } = harness();
  for (const bad of ['[?62c\r', '[?62c\n', '[?62c ']) {
    const result = broker.submitTerminalReply({ pairId: 'da1-primary-device-attributes', bytes: bad });
    assert.equal(result.outcome, WRITE_OUTCOMES.REJECTED);
  }
  assert.equal(writes.length, 0);
  db.close?.();
});

test('an unapproved reply pair and a disabled pair are both refused', () => {
  const { broker, writes, db } = harness();
  assert.equal(
    broker.submitTerminalReply({ pairId: 'xtversion', bytes: 'anything' }).reason,
    'terminal-reply-pair-unknown',
  );
  // CPR ships disabled: it is the one non-constant pair and needs a recorded decision.
  assert.equal(
    broker.submitTerminalReply({ pairId: 'cpr-cursor-position-report', bytes: '[12;40R' }).reason,
    'terminal-reply-pair-not-enabled',
  );
  assert.equal(writes.length, 0);
  db.close?.();
});

test('cursor position report is written only when explicitly enabled, and only in grammar', () => {
  const { broker, writes, db } = harness({ allowCursorPositionReport: true });
  assert.equal(
    broker.submitTerminalReply({ pairId: 'cpr-cursor-position-report', bytes: '[12;40R' }).outcome,
    WRITE_OUTCOMES.WRITTEN,
  );
  // Anything outside the digits-only grammar cannot ride the same pair.
  assert.equal(
    broker.submitTerminalReply({ pairId: 'cpr-cursor-position-report', bytes: '[12;whoamiR' }).outcome,
    WRITE_OUTCOMES.REJECTED,
  );
  assert.equal(writes.length, 1);
  db.close?.();
});

test('a reply flood withdraws reply authority for the rest of the epoch', () => {
  const { broker, writes, db } = harness();
  let admitted = 0;
  for (let index = 0; index < 200; index += 1) {
    const result = broker.submitTerminalReply({
      pairId: 'dsr-device-status', bytes: '[0n',
    });
    if (result.outcome === WRITE_OUTCOMES.WRITTEN) admitted += 1;
  }
  assert.ok(admitted <= 64, `flood admitted ${admitted} replies, budget is 64`);
  assert.equal(broker.state.replyLimiter.withdrawn, true);
  // Withdrawal is for the epoch: even after the window would have reset, silence.
  assert.equal(
    broker.submitTerminalReply({ pairId: 'dsr-device-status', bytes: '[0n' }).outcome,
    WRITE_OUTCOMES.REJECTED,
  );
  assert.equal(writes.length, admitted);
  db.close?.();
});

test('replies fall silent in private input, blocked and ended states', () => {
  const { broker, db } = harness();
  broker.stopCapture('private_input_signal');
  assert.match(
    broker.submitTerminalReply({ pairId: 'dsr-device-status', bytes: '[0n' }).reason,
    /private-input/,
  );

  const second = harness();
  second.broker.setProcessState('ended');
  assert.equal(
    second.broker.submitTerminalReply({ pairId: 'dsr-device-status', bytes: '[0n' }).outcome,
    WRITE_OUTCOMES.REJECTED,
  );
  db.close?.(); second.db.close?.();
});

// ── Revocation ───────────────────────────────────────────────

test('revoking input blocks immediately and admits nothing afterwards', () => {
  const { broker, writes, db } = harness();
  broker.revokeInput('profile-revoked');
  const result = broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: 'x' });
  assert.equal(result.outcome, WRITE_OUTCOMES.BLOCKED);
  assert.equal(writes.length, 0);
  assert.equal(readInputEpochFence(db, EPOCH).state, 'input_blocked');
  db.close?.();
});

test('a write attempted while another write is in flight is refused, never interleaved', () => {
  let inner = null;
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  db.prepare(`
    INSERT INTO agent_sessions (session_id, project_id, agent_id, created_at, updated_at)
    VALUES (?, 'orbit', 'claude-code', '2026-08-31T00:00:00.000Z', '2026-08-31T00:00:00.000Z')
  `).run(SESSION);
  const supervisorInstanceId = mintSupervisorInstanceId();
  openInputEpochFence(db, { epochId: EPOCH, sessionId: SESSION, supervisorInstanceId });
  _resetFrameRegistryForTests();

  const writes = [];
  const broker = createInputBroker({
    db,
    sessionId: SESSION,
    epochId: EPOCH,
    supervisorInstanceId,
    ptyWrite: (payload) => {
      writes.push(payload);
      // A hostile or buggy listener tries to emit a reply mid-frame.
      if (inner === null) {
        inner = broker.submitTerminalReply({ pairId: 'dsr-device-status', bytes: '[0n' });
      }
      return { ok: true };
    },
  });

  broker.submitStreamingFrame({ frameId: broker.mintStreamingFrame(), payload: 'outer' });
  assert.equal(inner.outcome, WRITE_OUTCOMES.REJECTED);
  assert.equal(inner.reason, 'write-reentrancy-refused');
  assert.deepEqual(writes, ['outer']);
  db.close?.();
});
