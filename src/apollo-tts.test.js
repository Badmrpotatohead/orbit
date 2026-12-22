// ============================================================
// Orbit — Apollo TTS module tests (Phase 7c — #2275)
// ============================================================
// Run via: node --test src/apollo-tts.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  hasElevenLabsByokKey,
  resolveElevenLabsApiKey,
  synthesizeSpeech,
  relayElevenLabsTts,
  beginServingTtsStream,
  finishTtsStream,
  cancelTtsStream,
  disposeTtsStream,
  getTtsStreamEntry,
  APOLLO_VOICE_ID,
  APOLLO_VOICE_ID_PIRATE,
  ELEVENLABS_MODEL_ID,
  _setTestHooks,
  _resetTestHooks,
  _getTtsStreamState,
  _resetTtsStreams,
} from './apollo-tts.js';

// ── Fake relay responses ─────────────────────────────────────────────────────

function fakeAudioResponse() {
  const body = new ReadableStream({
    start(c) { c.enqueue(new Uint8Array([0x49, 0x44, 0x33])); c.close(); },
  });
  return { ok: true, headers: new Headers({ 'content-type': 'audio/mpeg' }), body };
}
function fakeJsonError(error, status = 200) {
  return {
    ok: status < 400,
    headers: new Headers({ 'content-type': 'application/json' }),
    body: null,
    json: async () => ({ error }),
  };
}

function hooksWithJwt(fetchImpl, secrets = {}, apolloPersonality = 'casual') {
  return {
    loadConfig: () => ({ settings: { apolloPersonality } }),
    isVaultInitialized: () => true,
    getSecret: (s) => {
      if (s === 'sivants-jwt') return 'jwt-token';
      return Object.prototype.hasOwnProperty.call(secrets, s) ? secrets[s] : null;
    },
    fetch: fetchImpl,
  };
}

// ── BYOK key resolution ──────────────────────────────────────────────────────

test('hasElevenLabsByokKey is true only when an elevenlabs key is present', () => {
  _setTestHooks({ isVaultInitialized: () => true, getSecret: (s) => (s === 'elevenlabs' ? 'sk-el' : null) });
  assert.equal(hasElevenLabsByokKey(), true);
  _setTestHooks({ isVaultInitialized: () => true, getSecret: () => null });
  assert.equal(hasElevenLabsByokKey(), false);
  _setTestHooks({ isVaultInitialized: () => false, getSecret: () => 'sk-el' });
  assert.equal(hasElevenLabsByokKey(), false);
  _resetTestHooks();
});

test('resolveElevenLabsApiKey returns byok when present, subscription otherwise', () => {
  _setTestHooks({ isVaultInitialized: () => true, getSecret: (s) => (s === 'elevenlabs' ? '  sk-el  ' : null) });
  assert.deepEqual(resolveElevenLabsApiKey(), { key: 'sk-el', source: 'byok' });
  _setTestHooks({ isVaultInitialized: () => true, getSecret: () => null });
  assert.deepEqual(resolveElevenLabsApiKey(), { key: null, source: 'subscription' });
  _resetTestHooks();
});

// ── relay request shape ──────────────────────────────────────────────────────

test('relayElevenLabsTts posts the Apollo voice id and turbo model', async () => {
  let captured = null;
  _setTestHooks(hooksWithJwt(async (url, opts) => {
    captured = { url, body: JSON.parse(opts.body), headers: opts.headers };
    return fakeAudioResponse();
  }));
  const relay = await relayElevenLabsTts({ text: 'hello', sessionId: 'vs_1', useByokKey: false });
  assert.equal(relay.ok, true);
  assert.ok(captured.url.endsWith('/tts/elevenlabs'));
  assert.equal(captured.body.voice_id, APOLLO_VOICE_ID);
  assert.equal(captured.body.voice_id, 'lUTamkMw7gOzZbFIwmq4');
  assert.equal(captured.body.model_id, ELEVENLABS_MODEL_ID);
  assert.equal(captured.body.session_id, 'vs_1');
  assert.equal(captured.body.use_byok_key, false);
  assert.equal(captured.headers.Authorization, 'Bearer jwt-token');
  _resetTtsStreams();
  _resetTestHooks();
});

test('relayElevenLabsTts selects the pirate voice only for the pirate personality', async () => {
  for (const [personality, expectedVoiceId] of [
    ['collaborative', APOLLO_VOICE_ID],
    ['professional', APOLLO_VOICE_ID],
    ['casual', APOLLO_VOICE_ID],
    ['pirate', APOLLO_VOICE_ID_PIRATE],
  ]) {
    let captured = null;
    _setTestHooks(hooksWithJwt(async (_url, opts) => {
      captured = JSON.parse(opts.body);
      return fakeAudioResponse();
    }, {}, personality));

    const relay = await relayElevenLabsTts({
      text: 'ahoy', sessionId: `vs_${personality}`, useByokKey: false,
    });
    assert.equal(relay.ok, true);
    assert.equal(captured.voice_id, expectedVoiceId);
  }
  _resetTestHooks();
});

test('relayElevenLabsTts returns upstream_unavailable when no subscription token', async () => {
  _setTestHooks({ isVaultInitialized: () => false, getSecret: () => null, fetch: async () => fakeAudioResponse() });
  const relay = await relayElevenLabsTts({ text: 'hi', sessionId: 'vs_x', useByokKey: false });
  assert.equal(relay.ok, false);
  assert.equal(relay.error, 'upstream_unavailable');
  _resetTestHooks();
});

// ── synthesizeSpeech envelopes ───────────────────────────────────────────────

test('synthesizeSpeech rejects empty text with reason no_text', async () => {
  const env = await synthesizeSpeech({ text: '   ', sessionId: 'vs_empty' });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'no_text');
});

test('synthesizeSpeech maps quota_exhausted to reason elevenlabs_quota', async () => {
  _setTestHooks(hooksWithJwt(async () => fakeJsonError('quota_exhausted')));
  const env = await synthesizeSpeech({ text: 'over budget', sessionId: 'vs_q' });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'elevenlabs_quota');
  assert.match(env.summary, /system voice/i);
  assert.equal(_getTtsStreamState().count, 0);
  _resetTestHooks();
});

test('synthesizeSpeech maps an unreachable relay to elevenlabs_unavailable', async () => {
  _setTestHooks(hooksWithJwt(async () => { throw new Error('ECONNREFUSED'); }));
  const env = await synthesizeSpeech({ text: 'hello there', sessionId: 'vs_u' });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'elevenlabs_unavailable');
  assert.equal(_getTtsStreamState().count, 0);
  _resetTestHooks();
});

test('synthesizeSpeech returns an audioStreamUrl and registers the stream', async () => {
  _resetTtsStreams();
  _setTestHooks(hooksWithJwt(async () => fakeAudioResponse()));
  const env = await synthesizeSpeech({ text: 'all good', sessionId: 'vs_ok' });
  assert.equal(env.status, 'ok');
  assert.equal(env.data.provider, 'elevenlabs');
  assert.equal(env.data.byokUsed, false);
  assert.equal(env.data.audioStreamUrl, '/api/apollo/tts/stream?sessionId=vs_ok');
  // The envelope must NOT carry an audio Buffer — only the stream URL.
  assert.equal('audioBuffer' in env.data, false);
  assert.equal(_getTtsStreamState().count, 1);
  assert.ok(getTtsStreamEntry('vs_ok'));
  _resetTtsStreams();
  _resetTestHooks();
});

test('synthesizeSpeech reports byokUsed when an elevenlabs key is in the vault', async () => {
  _resetTtsStreams();
  _setTestHooks(hooksWithJwt(async () => fakeAudioResponse(), { elevenlabs: 'sk-el-byok' }));
  const env = await synthesizeSpeech({ text: 'byok path', sessionId: 'vs_byok' });
  assert.equal(env.status, 'ok');
  assert.equal(env.data.byokUsed, true);
  _resetTtsStreams();
  _resetTestHooks();
});

// ── stream registry lifecycle ────────────────────────────────────────────────

test('beginServingTtsStream yields a Node stream once, then nothing', async () => {
  _resetTtsStreams();
  _setTestHooks(hooksWithJwt(async () => fakeAudioResponse()));
  await synthesizeSpeech({ text: 'serve me', sessionId: 'vs_serve' });
  const stream = beginServingTtsStream('vs_serve');
  assert.ok(stream instanceof Readable);
  // A second begin on the same session is refused (already serving).
  assert.equal(beginServingTtsStream('vs_serve'), null);
  finishTtsStream('vs_serve');
  assert.equal(_getTtsStreamState().count, 0);
  _resetTestHooks();
});

test('beginServingTtsStream returns null for an unknown session', () => {
  _resetTtsStreams();
  assert.equal(beginServingTtsStream('vs_nope'), null);
});

test('cancelTtsStream removes the session and reports it was found', async () => {
  _resetTtsStreams();
  _setTestHooks(hooksWithJwt(async () => fakeAudioResponse()));
  await synthesizeSpeech({ text: 'cancel me', sessionId: 'vs_cancel' });
  beginServingTtsStream('vs_cancel');
  assert.equal(cancelTtsStream('vs_cancel', { bargeIn: true, played: 1.2, total: 4 }), true);
  assert.equal(_getTtsStreamState().count, 0);
  // Cancelling an unknown session is a harmless false.
  assert.equal(cancelTtsStream('vs_cancel', { bargeIn: true }), false);
  _resetTestHooks();
});

test('disposeTtsStream is idempotent', async () => {
  _resetTtsStreams();
  _setTestHooks(hooksWithJwt(async () => fakeAudioResponse()));
  await synthesizeSpeech({ text: 'dispose me', sessionId: 'vs_dispose' });
  disposeTtsStream('vs_dispose');
  disposeTtsStream('vs_dispose');
  assert.equal(_getTtsStreamState().count, 0);
  _resetTestHooks();
});
