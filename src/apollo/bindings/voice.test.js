// ============================================================
// Orbit — Apollo Voice binding tests (Phase 7a — #2268)
// ============================================================
// Run via: node --test src/apollo/bindings/voice.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startVoiceListening,
  stopVoiceListening,
  speakResponse,
  VOICE_BINDINGS,
  _resetVoiceState,
  _getActiveVoiceSession,
} from './voice.js';

// ── startVoiceListening ──────────────────────────────────────────────────────

test('startVoiceListening returns ok with a session handle', () => {
  _resetVoiceState();
  const env = startVoiceListening();
  assert.equal(env.status, 'ok');
  assert.match(env.data.sessionId, /^vs_[0-9a-f]+$/);
  assert.equal(env.data.provider, 'web-speech');
  assert.equal(env.summary, 'Voice listening started');
  _resetVoiceState();
});

// ── single-flight ────────────────────────────────────────────────────────────

test('a second startVoiceListening while active returns failed_recoverable', () => {
  _resetVoiceState();
  const first = startVoiceListening();
  assert.equal(first.status, 'ok');

  const second = startVoiceListening();
  assert.equal(second.status, 'failed_recoverable');
  assert.equal(second.reason, 'Voice session already active');
  _resetVoiceState();
});

// ── stopVoiceListening ───────────────────────────────────────────────────────

test('stopVoiceListening clears single-flight and returns a null transcript', async () => {
  _resetVoiceState();
  const started = startVoiceListening();
  const env = await stopVoiceListening(started.data.sessionId);

  assert.equal(env.status, 'ok');
  assert.equal(env.data.sessionId, started.data.sessionId);
  assert.equal(env.data.transcribedText, null);
  assert.equal(env.data.provider, 'web-speech');
  assert.equal(typeof env.data.durationMs, 'number');
  assert.equal(_getActiveVoiceSession(), null);

  // The slot is free — a fresh session can start again.
  assert.equal(startVoiceListening().status, 'ok');
  _resetVoiceState();
});

test('stopVoiceListening with a non-matching id leaves the active session intact', async () => {
  _resetVoiceState();
  const started = startVoiceListening();
  await stopVoiceListening('vs_does_not_match');
  assert.notEqual(_getActiveVoiceSession(), null);
  assert.equal(_getActiveVoiceSession().sessionId, started.data.sessionId);
  _resetVoiceState();
});

// ── Whisper mode (Phase 7b.1) ────────────────────────────────────────────────

test('stopVoiceListening in whisper mode with no audio returns invalid_audio', async () => {
  _resetVoiceState();
  const started = startVoiceListening();
  const env = await stopVoiceListening(started.data.sessionId, { sttProvider: 'whisper' });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'invalid_audio');
  // Single-flight slot is still cleared on a whisper stop.
  assert.equal(_getActiveVoiceSession(), null);
  _resetVoiceState();
});

// ── speakResponse (Phase 7c) ─────────────────────────────────────────────────

test('speakResponse with empty text returns failed_recoverable no_text', async () => {
  const env = await speakResponse({ text: '   ', sessionId: 'vs_speak' });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'no_text');
});

test('speakResponse with no args returns failed_recoverable no_text', async () => {
  const env = await speakResponse();
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'no_text');
});

// ── metadata ─────────────────────────────────────────────────────────────────

test('VOICE_BINDINGS declares the Voice tier and single-flight on start', () => {
  assert.equal(VOICE_BINDINGS['orbit.startVoiceListening'].tier, 'Voice');
  assert.equal(VOICE_BINDINGS['orbit.startVoiceListening'].singleFlight, true);
  assert.equal(VOICE_BINDINGS['orbit.startVoiceListening'].destructive, false);
  assert.equal(VOICE_BINDINGS['orbit.startVoiceListening'].affectsProduction, false);
  assert.ok(VOICE_BINDINGS['orbit.stopVoiceListening']);
  assert.equal(VOICE_BINDINGS['orbit.stopVoiceListening'].tier, 'Voice');
});

test('VOICE_BINDINGS declares speakResponse on the Voice tier, non-destructive', () => {
  const meta = VOICE_BINDINGS['orbit.speakResponse'];
  assert.ok(meta);
  assert.equal(meta.tier, 'Voice');
  assert.equal(meta.destructive, false);
  assert.equal(meta.affectsProduction, false);
  assert.equal(meta.batchable, false);
});
