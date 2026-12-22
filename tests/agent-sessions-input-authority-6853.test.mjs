// Agent Sessions — input authority acceptance fixtures.
//
// These pin the two hardest promises in spec v0.4: invariant I6 (one writer, no
// replay, at most one PTY write attempt) and invariant I9 (raw input never
// persists from the input path). Both were BLOCKER findings in audit-004, so the
// tests are written as adversarial fixtures rather than happy-path coverage.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FRAME_LANES,
  classifyFrameId,
  forgetEpochFrames,
  frameBinding,
  isTrustedFrameId,
  isWellFormedFrameId,
  mintFrameId,
  settleFrameId,
  _frameRegistrySizeForTests,
  _resetFrameRegistryForTests,
} from '../src/agent-sessions/frame-id.js';

import {
  ensureAgentSessionsSchema,
  openAgentSessionsDatabase,
  AGENT_SESSION_TABLES,
} from '../src/agent-sessions/schema.js';

import {
  FENCE_ADMISSION,
  blockInputEpoch,
  claimComposerWrite,
  commitCaptureStop,
  commitComposerAccepted,
  fenceAdmitsInput,
  mintSupervisorInstanceId,
  openInputEpochFence,
  readComposerReceipt,
  readInputEpochFence,
  reconcileComposerReceipts,
  reconcileInputFences,
  settleComposerReceipt,
} from '../src/agent-sessions/input-fence.js';

import {
  AXES,
  PRODUCT_LABELS,
  launchRefusalMessage,
  recomputeOutcome,
} from '../src/agent-sessions/outcome-matrix.js';

const SESSION = 'session-fixture';
const EPOCH = 'epoch-fixture';

function freshDb() {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  db.prepare(`
    INSERT INTO agent_sessions (session_id, project_id, agent_id, created_at, updated_at)
    VALUES (?, 'orbit', 'claude-code', '2026-08-31T00:00:00.000Z', '2026-08-31T00:00:00.000Z')
  `).run(SESSION);
  return db;
}

function totalPersistedRows(db) {
  let total = 0;
  for (const table of AGENT_SESSION_TABLES) {
    total += Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  }
  return total;
}

// ── Frame identity (I6) ──────────────────────────────────────

test('a frame id is well formed, trusted only when this process minted it', () => {
  _resetFrameRegistryForTests();
  const id = mintFrameId({
    sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.STREAMING, authorityGeneration: 1, sequence: 0,
  });
  assert.match(id, /^asf1:[0-9a-f]{32}$/);
  assert.equal(isTrustedFrameId(id), true);

  // Structurally perfect, but not minted here. This is the exact shape a hostile
  // caller or a replayed frame from another process would present.
  const forged = 'asf1:0123456789abcdef0123456789abcdef';
  assert.equal(isWellFormedFrameId(forged), true);
  assert.equal(isTrustedFrameId(forged), false);
  assert.equal(classifyFrameId(forged, { sessionId: SESSION }).disposition, 'reject');
});

test('a repeated frame id is a duplicate and never earns a second PTY call', () => {
  _resetFrameRegistryForTests();
  const id = mintFrameId({
    sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.STREAMING, authorityGeneration: 3, sequence: 7,
  });
  const expected = { sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.STREAMING, authorityGeneration: 3 };

  assert.equal(classifyFrameId(id, expected).disposition, 'accept');
  assert.equal(settleFrameId(id, 'written'), true);

  // The second arrival carries a DIFFERENT payload. The contract is that we never
  // compare, hash, store or derive from it — classification depends on the id
  // alone, so there is no code path here that can touch the payload at all.
  const second = classifyFrameId(id, expected);
  assert.equal(second.disposition, 'duplicate');
  assert.equal(second.outcome, 'written');
  assert.equal(settleFrameId(id, 'written'), false, 'a settled frame cannot be settled twice');
});

test('a frame bound to another epoch, lane or authority generation is rejected', () => {
  _resetFrameRegistryForTests();
  const id = mintFrameId({
    sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.STREAMING, authorityGeneration: 2, sequence: 1,
  });
  assert.match(classifyFrameId(id, { epochId: 'other-epoch' }).reason, /binding-mismatch:epoch/);
  assert.match(classifyFrameId(id, { lane: FRAME_LANES.COMPOSER }).reason, /binding-mismatch:lane/);
  assert.match(classifyFrameId(id, { authorityGeneration: 99 }).reason, /binding-mismatch:authority-generation/);
});

test('frame ids carry no payload-derived material and are dropped with their epoch', () => {
  _resetFrameRegistryForTests();
  const secret = 'correct horse battery staple';
  const ids = [];
  for (let index = 0; index < 32; index += 1) {
    // mintFrameId accepts no payload parameter at all, which is the structural
    // guarantee that a secret cannot be encoded into an identifier.
    ids.push(mintFrameId({
      sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.STREAMING, authorityGeneration: 1, sequence: index,
    }));
  }
  for (const id of ids) {
    assert.equal(id.includes(secret), false);
    assert.equal(frameBinding(id).sessionId, SESSION);
  }
  assert.equal(forgetEpochFrames(EPOCH), 32);
  assert.equal(_frameRegistrySizeForTests(), 0);
});

// ── Streaming lane leaves no durable trace (I9 / section 12.8) ───

test('streaming keystrokes add zero persisted rows, whatever the keystroke count', () => {
  _resetFrameRegistryForTests();
  const db = freshDb();
  const supervisor = mintSupervisorInstanceId();
  openInputEpochFence(db, { epochId: EPOCH, sessionId: SESSION, supervisorInstanceId: supervisor });

  const baseline = totalPersistedRows(db);

  // Two very different volumes of raw input. The persisted row count must be
  // identical for both, or keystroke count is observable from storage.
  for (let index = 0; index < 5; index += 1) {
    const id = mintFrameId({
      sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.STREAMING, authorityGeneration: 1, sequence: index,
    });
    settleFrameId(id, 'written');
  }
  const afterFive = totalPersistedRows(db);

  for (let index = 5; index < 2_005; index += 1) {
    const id = mintFrameId({
      sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.STREAMING, authorityGeneration: 1, sequence: index,
    });
    settleFrameId(id, 'written');
  }
  const afterTwoThousand = totalPersistedRows(db);

  assert.equal(afterFive, baseline, 'five keystrokes persisted a row');
  assert.equal(afterTwoThousand, baseline, 'two thousand keystrokes persisted a row');
  db.close?.();
});

// ── Capture stop is irreversible and single-valued (I9) ──────

test('capture stop commits exactly one marker, is idempotent, and never reverses', () => {
  const db = freshDb();
  const supervisor = mintSupervisorInstanceId();
  openInputEpochFence(db, { epochId: EPOCH, sessionId: SESSION, supervisorInstanceId: supervisor });

  const first = commitCaptureStop(db, { epochId: EPOCH, reason: 'private_input_signal' });
  assert.equal(first.ok, true);
  assert.equal(first.alreadyStopped, false);
  assert.equal(first.captureGeneration, 1);

  // Repeating the user's action is a no-op that adds no row and reports the same
  // generation — the spec requires the manual and trusted paths share one fence.
  const second = commitCaptureStop(db, { epochId: EPOCH, reason: 'manual_stop_recording' });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyStopped, true);
  assert.equal(second.captureGeneration, 1);

  const fence = readInputEpochFence(db, EPOCH);
  assert.equal(fence.state, 'capture_stopped');
  assert.equal(fence.capture_stopped_generation, 1);

  // The storage layer itself refuses to clear or change the marker, so a future
  // caller cannot resume recording inside this epoch even by mistake.
  assert.throws(() => {
    db.prepare('UPDATE agent_session_input_fences SET capture_stopped_generation = NULL WHERE epoch_id = ?').run(EPOCH);
  }, /cannot be cleared/);
  assert.throws(() => {
    db.prepare('UPDATE agent_session_input_fences SET capture_stopped_generation = 9 WHERE epoch_id = ?').run(EPOCH);
  }, /irreversible and single-valued/);

  assert.equal(commitCaptureStop(db, { epochId: EPOCH, reason: 'not-a-real-reason' }).ok, false);
  db.close?.();
});

// ── Supervisor loss permanently blocks the epoch (I6) ────────

test('a fence written by a lost supervisor can never admit input again', () => {
  const db = freshDb();
  const original = mintSupervisorInstanceId();
  openInputEpochFence(db, { epochId: EPOCH, sessionId: SESSION, supervisorInstanceId: original });

  assert.equal(
    fenceAdmitsInput(readInputEpochFence(db, EPOCH), { supervisorInstanceId: original }).admission,
    FENCE_ADMISSION.ADMIT,
  );

  // A replacement Supervisor starts. Reconciliation runs BEFORE any writer.
  const replacement = mintSupervisorInstanceId();
  const reconciled = reconcileInputFences(db, { liveSupervisorInstanceId: replacement });
  assert.deepEqual(reconciled.blocked, [EPOCH]);

  const after = readInputEpochFence(db, EPOCH);
  assert.equal(after.state, 'input_blocked');
  assert.equal(after.blocked_reason, 'supervisor-lost-epoch-non-reattachable');

  // Neither the replacement nor a resurrected original may write.
  assert.equal(fenceAdmitsInput(after, { supervisorInstanceId: replacement }).admission, FENCE_ADMISSION.BLOCKED);
  assert.equal(fenceAdmitsInput(after, { supervisorInstanceId: original }).admission, FENCE_ADMISSION.BLOCKED);

  // And there is no path back: blocking is terminal for input.
  assert.equal(blockInputEpoch(db, { epochId: EPOCH, reason: 'again' }).ok, false);
  db.close?.();
});

test('a stale authority generation cannot write even to an open fence', () => {
  const db = freshDb();
  const supervisor = mintSupervisorInstanceId();
  openInputEpochFence(db, {
    epochId: EPOCH, sessionId: SESSION, supervisorInstanceId: supervisor, inputAuthorityGeneration: 4,
  });
  const fence = readInputEpochFence(db, EPOCH);
  assert.equal(fenceAdmitsInput(fence, { supervisorInstanceId: supervisor, inputAuthorityGeneration: 4 }).admission, FENCE_ADMISSION.ADMIT);
  assert.equal(fenceAdmitsInput(fence, { supervisorInstanceId: supervisor, inputAuthorityGeneration: 3 }).admission, FENCE_ADMISSION.BLOCKED);
  db.close?.();
});

// ── Composer lane: durable, one attempt, never retried ───────

test('composer delivery is accepted, claimed once, and settled once', () => {
  _resetFrameRegistryForTests();
  const db = freshDb();
  const supervisor = mintSupervisorInstanceId();
  openInputEpochFence(db, { epochId: EPOCH, sessionId: SESSION, supervisorInstanceId: supervisor });

  const frameId = mintFrameId({
    sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.COMPOSER, authorityGeneration: 1, sequence: 0,
  });
  const accepted = commitComposerAccepted(db, {
    frameId, sessionId: SESSION, epochId: EPOCH, internalSequence: 0, leaseId: 'lease-1', authorityGeneration: 1,
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.replayed, false);

  // A second accept of the same frame is a replay, not a new frame.
  const replay = commitComposerAccepted(db, {
    frameId, sessionId: SESSION, epochId: EPOCH, internalSequence: 0, leaseId: 'lease-1', authorityGeneration: 1,
  });
  assert.equal(replay.replayed, true);

  assert.equal(claimComposerWrite(db, { frameId }).ok, true);
  assert.equal(claimComposerWrite(db, { frameId }).ok, false, 'a claim is single-use');

  assert.equal(settleComposerReceipt(db, { frameId, state: 'written' }).ok, true);
  assert.equal(readComposerReceipt(db, frameId).state, 'written');
  assert.equal(settleComposerReceipt(db, { frameId, state: 'written' }).ok, false);
  db.close?.();
});

test('an unresolved composer receipt becomes partial_or_unknown and blocks its epoch, never retried', () => {
  _resetFrameRegistryForTests();
  const db = freshDb();
  const supervisor = mintSupervisorInstanceId();
  openInputEpochFence(db, { epochId: EPOCH, sessionId: SESSION, supervisorInstanceId: supervisor });

  const acceptedOnly = mintFrameId({
    sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.COMPOSER, authorityGeneration: 1, sequence: 0,
  });
  const claimedNotSettled = mintFrameId({
    sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.COMPOSER, authorityGeneration: 1, sequence: 1,
  });
  commitComposerAccepted(db, {
    frameId: acceptedOnly, sessionId: SESSION, epochId: EPOCH, internalSequence: 0, leaseId: 'l', authorityGeneration: 1,
  });
  commitComposerAccepted(db, {
    frameId: claimedNotSettled, sessionId: SESSION, epochId: EPOCH, internalSequence: 1, leaseId: 'l', authorityGeneration: 1,
  });
  claimComposerWrite(db, { frameId: claimedNotSettled });

  // Simulated crash: the process dies here. Startup reconciliation runs.
  const reconciled = reconcileComposerReceipts(db);
  assert.equal(reconciled.converted.length, 2);
  assert.deepEqual(reconciled.blockedEpochs, [EPOCH]);

  assert.equal(readComposerReceipt(db, acceptedOnly).state, 'partial_or_unknown');
  assert.equal(readComposerReceipt(db, claimedNotSettled).state, 'partial_or_unknown');
  assert.equal(readInputEpochFence(db, EPOCH).state, 'input_blocked');

  // Running reconciliation again must not resurrect, retry or re-settle anything.
  const again = reconcileComposerReceipts(db);
  assert.equal(again.converted.length, 0);
  db.close?.();
});

test('two writers racing one composer sequence cannot both persist', () => {
  _resetFrameRegistryForTests();
  const db = freshDb();
  openInputEpochFence(db, { epochId: EPOCH, sessionId: SESSION, supervisorInstanceId: mintSupervisorInstanceId() });
  const first = mintFrameId({
    sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.COMPOSER, authorityGeneration: 1, sequence: 0,
  });
  const second = mintFrameId({
    sessionId: SESSION, epochId: EPOCH, lane: FRAME_LANES.COMPOSER, authorityGeneration: 1, sequence: 0,
  });
  assert.equal(commitComposerAccepted(db, {
    frameId: first, sessionId: SESSION, epochId: EPOCH, internalSequence: 0, leaseId: 'l', authorityGeneration: 1,
  }).ok, true);

  // Same epoch, same internal sequence, different frame id: the unique index makes
  // this impossible, so the second window's frame is refused rather than written.
  const clash = commitComposerAccepted(db, {
    frameId: second, sessionId: SESSION, epochId: EPOCH, internalSequence: 0, leaseId: 'l', authorityGeneration: 1,
  });
  assert.equal(clash.ok, false);
  db.close?.();
});

// ── Outcome matrix (section 4.5) ─────────────────────────────

const PASSING_RECORD = Object.freeze({
  [AXES.VENDOR_POLICY]: 'EMBED_ALLOWED',
  [AXES.INTERACTION]: 'RAW_ONLY',
  [AXES.PROJECT_ACCESS]: 'NOT_PROVED',
  [AXES.FULL_ACCESS]: 'FULL_ACCESS_ALLOWED',
  [AXES.AUTH_BOUNDARY]: 'AUTH_BOUNDARY_PROVED',
  [AXES.DEVELOPER_PARITY]: 'DEVELOPER_PARITY_PASS',
  [AXES.TRANSCRIPT]: 'LOCAL_TRANSCRIPT_APPROVED',
  [AXES.SAVE_AS]: 'SAVE_AS_APPROVED',
  [AXES.PIPELINE_CANDIDATE_UI]: 'UI_CANDIDATE_APPROVED',
  [AXES.AGENT_CANDIDATE_TOOL]: 'NO_AGENT_TOOL',
});
const ALL_GATES = Object.freeze({
  soleWriter: true, exactProcessIdentity: true, terminalRenderer: true, profileLabel: true,
});

test('an empty record fails closed on every axis', () => {
  const outcome = recomputeOutcome({});
  assert.equal(outcome.canLaunch, false);
  assert.equal(outcome.label, PRODUCT_LABELS.NONE);
  assert.equal(outcome.axes[AXES.VENDOR_POLICY], 'BLOCKED');
  assert.equal(outcome.axes[AXES.FULL_ACCESS], 'NOT_OFFERED');
  assert.equal(outcome.unrecognisedAxes.length, 10);
});

test('an unrecognised axis value is treated as a recorded refusal, not a grant', () => {
  const outcome = recomputeOutcome({
    recorded: { ...PASSING_RECORD, [AXES.VENDOR_POLICY]: 'EMBED_ALLOWED_PROBABLY' },
    gates: ALL_GATES,
  });
  assert.equal(outcome.axes[AXES.VENDOR_POLICY], 'BLOCKED');
  assert.equal(outcome.canLaunch, false);
});

test('the full recorded set with all gates earns Developer V1', () => {
  const outcome = recomputeOutcome({ recorded: PASSING_RECORD, gates: ALL_GATES });
  assert.equal(outcome.canLaunch, true);
  assert.equal(outcome.label, PRODUCT_LABELS.DEVELOPER_V1);
  assert.equal(outcome.aggregates.RAW_PARITY_FOUNDATION, true);
  assert.equal(outcome.aggregates.DEVELOPER_V1_RELEASE, true);
  assert.equal(outcome.projectAccessOffered, false, 'unproved Project Access is simply absent');
});

test('a blocked vendor-policy axis stops every launch and says so honestly', () => {
  const outcome = recomputeOutcome({
    recorded: { ...PASSING_RECORD, [AXES.VENDOR_POLICY]: 'BLOCKED' },
    gates: ALL_GATES,
  });
  assert.equal(outcome.canLaunch, false);
  assert.equal(outcome.label, PRODUCT_LABELS.NONE);
  assert.match(launchRefusalMessage(outcome), /vendor/i);
});

test('disabling transcript removes the Developer V1 label but keeps a truthful preview', () => {
  const outcome = recomputeOutcome({
    recorded: PASSING_RECORD, gates: ALL_GATES, flags: { transcriptDisabled: true },
  });
  assert.equal(outcome.canLaunch, true);
  assert.equal(outcome.label, PRODUCT_LABELS.RAW_FOUNDATION_PREVIEW);
  assert.equal(outcome.aggregates.DEVELOPER_V1_RELEASE, false);
});

test('disabling a non-waivable parity capability blocks both aggregates', () => {
  const outcome = recomputeOutcome({
    recorded: PASSING_RECORD,
    gates: ALL_GATES,
    flags: { disabledCapabilities: ['explicitCopyPaste'] },
  });
  assert.equal(outcome.canLaunch, false);
  assert.equal(outcome.aggregates.RAW_PARITY_FOUNDATION, false);
  assert.equal(outcome.aggregates.DEVELOPER_V1_RELEASE, false);
  assert.match(outcome.reasons.join('|'), /non-waivable-capability-disabled:explicitCopyPaste/);
});

test('composer degradation and a disabled agent tool change neither aggregate', () => {
  const outcome = recomputeOutcome({
    recorded: { ...PASSING_RECORD, [AXES.INTERACTION]: 'COMPOSER_AND_RAW' },
    gates: ALL_GATES,
    flags: { composerDisabled: true, agentCandidateToolDisabled: true },
  });
  assert.equal(outcome.label, PRODUCT_LABELS.DEVELOPER_V1);
  assert.equal(outcome.composerOffered, false);
});

test('a missing implementation gate blocks launch even with a perfect record', () => {
  const outcome = recomputeOutcome({
    recorded: PASSING_RECORD,
    gates: { ...ALL_GATES, soleWriter: false },
  });
  assert.equal(outcome.canLaunch, false);
  assert.match(outcome.failures.rawParityFoundation.join('|'), /implementationGate:soleWriter/);
});

test('turning off new sessions blocks launch regardless of the record', () => {
  const outcome = recomputeOutcome({
    recorded: PASSING_RECORD, gates: ALL_GATES, flags: { newSessionsDisabled: true },
  });
  assert.equal(outcome.canLaunch, false);
  assert.equal(outcome.label, PRODUCT_LABELS.NONE);
});
