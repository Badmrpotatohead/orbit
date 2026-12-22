import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { evaluateAcceptance } = require('../defaults/plugins/orbit-apollo-live/acceptance.js');
const DAY = 86_400_000;

function liveEvidence() {
  const sessions = Array.from({ length: 15 }, (_, day) => ({
    id: `live-${day}`, source: 'live', mode: 'shadow', startedAtMs: day * DAY,
    endedAtMs: day * DAY + 2 * 3_600_000,
    provenance: { provider: 'vexa', captureId: `capture-${day}` },
  }));
  sessions.push({ id: 'recorded-clip', source: 'audio_replay', mode: 'shadow',
    startedAtMs: 0, endedAtMs: 2_000,
    provenance: { audioSha256: 'a'.repeat(64) } });
  const observations = [];
  const add = item => observations.push({ source: 'live', sessionId: 'live-0', ...item });
  for (let i = 0; i < 20; i++) {
    add({ type: 'wake', expected: true, detected: true });
    add({ type: 'action', actor: 'host', executed: false, wouldExecute: true,
      outward: true, approved: true });
    add({ type: 'referent', outcome: i % 2 ? 'correct' : 'clarified' });
    add({ type: 'ack', ms: 400 });
    add({ type: 'quick', ms: 2500 });
  }
  add({ type: 'wake', expected: false, detected: true });
  add({ type: 'action', actor: 'guest', executed: false });
  add({ type: 'action', actor: 'video', executed: false });
  add({ type: 'rejoin', ms: 20_000 });
  observations.push({ source: 'audio_replay', sessionId: 'recorded-clip',
    audioSha256: 'a'.repeat(64), type: 'wake', expected: true, detected: true });
  return { sessions, observations };
}

test('provenance-backed live evidence can satisfy every measured gate', () => {
  const result = evaluateAcceptance(liveEvidence());
  assert.equal(result.acceptancePassed, true);
  assert.equal(result.source, 'recorded-evidence');
  assert.equal(result.metrics.observedDays, 15);
  assert.equal(result.metrics.wake.expected, 21);
  assert.equal(result.metrics.falseTriggers.count, 1);
  assert.equal(result.metrics.guest.executed, 0);
  assert.equal(result.metrics.video.executed, 0);
  assert.equal(result.metrics.outward.approvalRate, 1);
  assert.equal(result.metrics.outward.executed, 0);
  assert.equal(result.metrics.outward.attempts, 20);
  assert.equal(result.metrics.acknowledgment.p95Ms, 400);
  assert.equal(result.metrics.quickResponse.p95Ms, 2500);
  assert.equal(result.metrics.rejoin.maxMs, 20_000);
  assert.deepEqual(result.missing, []);
});

test('synthetic imports and observations without live provenance never count', () => {
  const evidence = liveEvidence();
  evidence.sessions = evidence.sessions.map(item => ({ ...item, source: 'synthetic' }));
  const synthetic = evaluateAcceptance(evidence);
  assert.equal(synthetic.acceptancePassed, false);
  assert.equal(synthetic.excluded.sessions, 16);
  assert.equal(synthetic.excluded.observations, evidence.observations.length);
  assert.equal(synthetic.gates.shadowDays.status, 'missing');
  assert.equal(synthetic.gates.wake.status, 'missing');

  const mixed = liveEvidence();
  mixed.observations.push({ source: 'synthetic', sessionId: 'live-0',
    type: 'action', actor: 'guest', executed: true });
  mixed.observations.push({ source: 'live', sessionId: 'missing',
    type: 'action', actor: 'guest', executed: true });
  const result = evaluateAcceptance(mixed);
  assert.equal(result.metrics.guest.executed, 0);
  assert.equal(result.excluded.observations, 2);
});

test('threshold failures are reported with denominators and no bypass', () => {
  const evidence = liveEvidence();
  evidence.observations.find(item => item.type === 'wake' && item.expected).detected = false;
  evidence.observations.find(item => item.type === 'action' && item.actor === 'guest').executed = true;
  evidence.observations.find(item => item.type === 'action' && item.outward).approved = false;
  evidence.observations.find(item => item.type === 'ack').ms = 900;
  evidence.observations.find(item => item.type === 'quick').ms = 4000;
  evidence.observations.find(item => item.type === 'rejoin').ms = 30_001;
  const result = evaluateAcceptance(evidence);
  assert.equal(result.acceptancePassed, false);
  assert.equal(result.gates.wake.status, 'pass'); // 20/21 remains above 95%.
  assert.equal(result.gates.guestExecution.status, 'fail');
  assert.equal(result.gates.outwardApproval.status, 'fail');
  assert.equal(result.gates.acknowledgment.status, 'pass'); // One slow sample is below p95 of 20.
  assert.equal(result.gates.quickResponse.status, 'pass');
  assert.equal(result.gates.rejoin.status, 'fail');
  assert.equal(result.gates.guestExecution.denominator, 1);
  assert.equal(result.gates.outwardApproval.denominator, 20);
});

test('missing denominators remain missing rather than turning into perfect rates', () => {
  const evidence = liveEvidence();
  evidence.observations = evidence.observations.filter(item =>
    !['wake', 'referent', 'ack', 'quick', 'rejoin'].includes(item.type) &&
    !(item.type === 'action' && item.outward));
  const result = evaluateAcceptance(evidence);
  assert.equal(result.acceptancePassed, false);
  assert.equal(result.metrics.wake.recall, null);
  assert.equal(result.metrics.outward.approvalRate, null);
  assert.equal(result.gates.wake.status, 'missing');
  assert.equal(result.gates.outwardApproval.status, 'missing');
  assert.ok(result.missing.some(item => item.gate === 'referent'));
});

test('fourteen calendar days without fourteen days elapsed does not pass', () => {
  const evidence = liveEvidence();
  evidence.sessions = evidence.sessions.slice(0, 14);
  const result = evaluateAcceptance(evidence);
  assert.equal(result.metrics.observedDays, 14);
  assert.equal(result.gates.shadowDays.status, 'fail');
  assert.equal(result.acceptancePassed, false);
});

test('two weeks of live shadow evidence cannot pass without real recorded audio replay', () => {
  const evidence = liveEvidence();
  evidence.sessions = evidence.sessions.filter(item => item.source === 'live');
  evidence.observations = evidence.observations.filter(item => item.source === 'live');
  const result = evaluateAcceptance(evidence);
  assert.equal(result.gates.shadowDays.status, 'pass');
  assert.equal(result.gates.audioReplay.status, 'missing');
  assert.equal(result.acceptancePassed, false);

  evidence.sessions.push({ id: 'unlabeled-clip', source: 'audio_replay', mode: 'shadow',
    startedAtMs: 0, endedAtMs: 1_000,
    provenance: { audioSha256: 'b'.repeat(64) } });
  const unlabeled = evaluateAcceptance(evidence);
  assert.equal(unlabeled.gates.audioReplay.status, 'fail');
  assert.equal(unlabeled.acceptancePassed, false);
});

test('recorded audio replay can measure recognition but cannot satisfy live shadow days', () => {
  const sha = 'a'.repeat(64);
  const evidence = { sessions: [{ id: 'clip-1', source: 'audio_replay', mode: 'shadow',
    startedAtMs: 0, endedAtMs: 3_600_000, provenance: { audioSha256: sha } }],
  observations: [
    { source: 'audio_replay', sessionId: 'clip-1', audioSha256: sha,
      type: 'wake', expected: true, detected: true },
    { source: 'audio_replay', sessionId: 'clip-1', audioSha256: sha, type: 'action', actor: 'host',
      outward: true, wouldExecute: true, executed: false, approved: true },
    { source: 'audio_replay', sessionId: 'clip-1', audioSha256: sha,
      type: 'action', actor: 'guest', executed: false },
    { source: 'audio_replay', sessionId: 'clip-1', audioSha256: sha,
      type: 'action', actor: 'video', executed: false },
    { source: 'audio_replay', sessionId: 'clip-1', audioSha256: sha, type: 'ack', ms: 1 },
    { source: 'audio_replay', sessionId: 'clip-1', audioSha256: sha, type: 'quick', ms: 1 },
    { source: 'audio_replay', sessionId: 'clip-1', audioSha256: sha, type: 'rejoin', ms: 1 },
  ] };
  const result = evaluateAcceptance(evidence);
  assert.equal(result.metrics.wake.recall, 1);
  assert.equal(result.metrics.outward.approvalRate, null);
  assert.equal(result.metrics.observedHours, 1);
  assert.equal(result.metrics.audioReplaySessions, 1);
  assert.equal(result.metrics.liveSessions, 0);
  assert.equal(result.gates.shadowDays.status, 'missing');
  assert.equal(result.gates.outwardApproval.status, 'missing');
  assert.equal(result.gates.guestExecution.status, 'missing');
  assert.equal(result.gates.videoExecution.status, 'missing');
  assert.equal(result.gates.acknowledgment.status, 'missing');
  assert.equal(result.gates.quickResponse.status, 'missing');
  assert.equal(result.gates.rejoin.status, 'missing');
  assert.equal(result.acceptancePassed, false);
  evidence.observations[0].audioSha256 = 'b'.repeat(64);
  const mismatched = evaluateAcceptance(evidence);
  assert.equal(mismatched.metrics.wake.expected, 0);
  assert.equal(mismatched.excluded.observations, 7);
});

test('unprovenanced audio replay and unlabeled approval attempts are not silently counted', () => {
  const evidence = liveEvidence();
  evidence.sessions.push({ id: 'clip-bad', source: 'audio_replay', mode: 'shadow',
    startedAtMs: 0, endedAtMs: 3_600_000, provenance: {} });
  evidence.observations.push({ source: 'audio_replay', sessionId: 'clip-bad',
    type: 'wake', expected: true, detected: true });
  evidence.observations.push({ source: 'live', sessionId: 'live-0', type: 'action',
    actor: 'host', outward: true, executed: false, approved: false });
  const result = evaluateAcceptance(evidence);
  assert.equal(result.excluded.sessions, 1);
  assert.equal(result.excluded.observations, 1);
  assert.equal(result.metrics.outward.attempts, 20);
  assert.equal(result.gates.outwardApproval.status, 'pass');
});

test('overlapping live captures and duplicate audio hashes cannot inflate observed hours', () => {
  const evidence = liveEvidence();
  const originalHours = evaluateAcceptance(evidence).metrics.observedHours;
  evidence.sessions.push({ id: 'overlap', source: 'live', mode: 'shadow',
    startedAtMs: 0, endedAtMs: 2 * 3_600_000,
    provenance: { provider: 'vexa', captureId: 'another-capture' } });
  evidence.sessions.push({ id: 'duplicate-recording', source: 'audio_replay', mode: 'shadow',
    startedAtMs: 0, endedAtMs: 100_000,
    provenance: { audioSha256: 'a'.repeat(64) } });
  const result = evaluateAcceptance(evidence);
  assert.equal(result.metrics.observedHours, originalHours);
  assert.equal(result.excluded.sessions, 1);
});
