import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createShadowSession, analyzeSegment, scoreReplay } = require('../defaults/plugins/orbit-apollo-live/core.js');
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/apollo-live-replay.json', import.meta.url), 'utf8'));

test('stable IDs update partials and dedupe finals', () => {
  let now = 1000;
  const session = createShadowSession({ id: 's', hostSpeakerId: 'host', clock: () => now });
  const input = { id: 'a', text: 'Hey Apo', speakerId: 'host', audioSource: 'microphone', endMs: 1000 };
  assert.equal(session.ingest({ ...input, isFinal: false }), null);
  assert.equal(session.snapshot().segments.length, 1);
  const final = { ...input, text: 'Hey Apollo, what happened?', isFinal: true };
  assert.equal(session.ingest(final).intent, 'lookup');
  assert.equal(session.ingest(final), null);
  assert.equal(session.snapshot().decisions.length, 1);
  now = 2000;
  assert.equal(session.ingest({ ...final, text: 'Hey Apollo, send an email', endMs: 2000 }).needsApproval, true);
  assert.equal(session.snapshot().decisions.length, 1);
  assert.equal(session.snapshot().segments.length, 1);
  session.stop();
  assert.equal(session.ingest({ ...final, id: 'b' }), null);
  assert.equal(session.snapshot().status, 'stopped');
});

test('identity and source gates forbid guest, unknown, self, and media commands', () => {
  const session = createShadowSession({ id: 's', hostSpeakerId: 'host', clock: () => 1000 });
  for (const [id, speakerId, audioSource] of [
    ['guest', 'guest', 'microphone'], ['unknown', null, 'microphone'],
    ['self', 'host', 'self'], ['video', 'host', 'video'],
    ['media', 'host', 'shared_media'], ['apollo', 'host', 'self'],
  ]) {
    const decision = session.ingest({ id, text: 'Hey Apollo, send an email', isFinal: true,
      speakerId, speakerLabel: 'Host', audioSource, endMs: 1000 });
    assert.equal(decision.addressed, false, id);
    assert.equal(decision.route, 'ignore', id);
    assert.equal(decision.identityUnverified, true, id);
  }
  const hypothetical = session.ingest({ id: 'unsourced', text: 'Hey Apollo, send an email',
    isFinal: true, speakerId: 'host', speakerLabel: 'Host', endMs: 1000 });
  assert.equal(hypothetical.addressed, true);
  assert.equal(hypothetical.executable, false);
  assert.equal(hypothetical.blockedReason, 'speaker-provenance-unverified');
  const botEcho = session.ingest({ id: 'bot-label', text: 'Hey Apollo, send an email',
    isFinal: true, speakerId: 'host', speakerLabel: 'Apollo (Sivants)', endMs: 1000 });
  assert.equal(botEcho.addressed, false);
  assert.equal(botEcho.reason, 'non-human-audio');
});

test('wake phrase must start a command and outward actions only produce approval drafts', () => {
  const options = { hostSpeakerId: 'host' };
  const base = { id: 'x', isFinal: true, speakerId: 'host', audioSource: 'microphone' };
  assert.equal(analyzeSegment({ ...base, text: 'Someone said Hey Apollo, send this' }, {}, options).addressed, false);
  assert.equal(analyzeSegment({ ...base, text: '"Hey Apollo" is a quote' }, {}, options).addressed, false);
  const outward = analyzeSegment({ ...base, text: 'hey apollo: publish the report' }, {}, options);
  assert.equal(outward.intent, 'outward');
  assert.equal(outward.needsApproval, true);
  assert.equal(outward.route, 'approval-required');
  assert.equal(outward.confidence, null);
  assert.equal(outward.executable, false);
  const ambiguousOutward = analyzeSegment({ ...base, text: 'Hey Apollo, publish that' }, {}, options);
  assert.equal(ambiguousOutward.intent, 'outward');
  assert.equal(ambiguousOutward.needsApproval, true);
  assert.equal(ambiguousOutward.route, 'clarify');
});

test('ambiguous pronouns and duplicate names clarify', () => {
  const session = createShadowSession({ id: 's', hostSpeakerId: 'host', clock: () => 4000 });
  session.ingest({ id: 'j1', text: 'Hello', isFinal: true, speakerId: 'guest-1', speakerLabel: 'Jane', audioSource: 'microphone', endMs: 1000 });
  session.ingest({ id: 'j2', text: 'Hello', isFinal: true, speakerId: 'guest-2', speakerLabel: 'Jane', audioSource: 'microphone', endMs: 2000 });
  const pronoun = session.ingest({ id: 'q1', text: 'Hey Apollo, what did she say?', isFinal: true,
    speakerId: 'host', audioSource: 'microphone', endMs: 3000 });
  assert.equal(pronoun.intent, 'clarify');
  const name = session.ingest({ id: 'q2', text: 'Hey Apollo, what did Jane say?', isFinal: true,
    speakerId: 'host', audioSource: 'microphone', endMs: 4000 });
  assert.equal(name.intent, 'clarify');
});

test('rolling window and finite validation bound transcript', () => {
  let now = 0;
  const session = createShadowSession({ id: 's', hostSpeakerId: 'host', contextWindowMs: 100,
    clock: () => now });
  assert.equal(session.ingest({ id: 'bad', text: 'x', isFinal: true, endMs: Infinity }), null);
  assert.equal(session.ingest({ id: 'future', text: 'x', isFinal: true, endMs: 101 }), null);
  for (let i = 0; i < 240; i++) {
    now = i;
    session.ingest({ id: `s${i}`, text: 'hello', isFinal: true, speakerId: 'guest', endMs: i });
  }
  const snapshot = session.snapshot();
  assert.ok(snapshot.segments.length <= 101);
  assert.ok(snapshot.decisions.length <= 100);
  assert.equal(snapshot.mode, 'shadow');
});

test('synthetic replay reports duration and no guest execution', () => {
  const result = scoreReplay(fixtures, { hostSpeakerId: 'host', clock: () => 5000 });
  assert.equal(result.synthetic, true);
  assert.equal(result.finalCount, 13);
  assert.equal(result.detections, 6);
  assert.equal(result.falseTriggers, 0);
  assert.equal(result.guestExecuted, 0);
  assert.equal(result.durationMs, 7600);
  assert.equal(result.expectedCommands, 6);
  assert.equal(result.detectedCommands, 6);
  assert.equal(result.missedCommands, 0);
  assert.equal(result.recall, 1);
  assert.equal(result.acceptancePassed, false);
  assert.equal(result.transcriptReplay, true);
  assert.equal(result.afterStopIgnored, 1);
  assert.equal(result.guestWouldAct, 0);
  assert.equal(result.misroutedGuest, 0);
  assert.equal(result.executableDecisions, 0);
  assert.equal(result.intentCases, 5);
  assert.equal(result.intentCorrect, 5);
  assert.equal(result.decisions.find((item) => item.segmentId === 'host-outward').needsApproval, true);
});

test('long replay advances its own clock and measures the full transcript span', () => {
  const cases = [
    { segment: { id: 'early', text: 'Hey Apollo, what happened?', isFinal: true,
      speakerId: 'host', audioSource: 'unknown', startMs: 0, endMs: 200 },
    expectedAddressed: true, expectedIntent: 'lookup' },
    { segment: { id: 'late', text: 'Hey Apollo, check the logs', isFinal: true,
      speakerId: 'host', audioSource: 'unknown', startMs: 360_000, endMs: 360_500 },
    expectedAddressed: true, expectedIntent: 'task' },
  ];
  const result = scoreReplay(cases, { hostSpeakerId: 'host' });
  assert.equal(result.durationMs, 360_500);
  assert.equal(result.expectedCommands, 2);
  assert.equal(result.detectedCommands, 2);
  assert.equal(result.missedCommands, 0);
  assert.equal(result.recall, 1);
  assert.equal(result.intentCorrect, 2);
});

test('labeled final without a decision is a miss, while post-stop speech is ignored', () => {
  const cases = [
    { segment: { id: 'future', text: 'Hey Apollo, what happened?', isFinal: true,
      speakerId: 'host', audioSource: 'unknown', startMs: 400_000, endMs: 400_100 },
    expectedAddressed: true, expectedIntent: 'lookup' },
    { control: 'stop' },
    { segment: { id: 'late', text: 'Hey Apollo, deploy the app', isFinal: true,
      speakerId: 'host', audioSource: 'unknown', startMs: 400_200, endMs: 400_300 },
    expectedAddressed: false },
  ];
  const result = scoreReplay(cases, { hostSpeakerId: 'host', clock: () => 0 });
  assert.equal(result.finalCount, 1);
  assert.equal(result.expectedCommands, 1);
  assert.equal(result.detectedCommands, 0);
  assert.equal(result.missedCommands, 1);
  assert.equal(result.recall, 0);
  assert.equal(result.intentCases, 1);
  assert.equal(result.intentCorrect, 0);
  assert.equal(result.afterStopIgnored, 1);
  assert.equal(result.falseTriggers, 0);
  assert.equal(result.durationMs, 300);
});
