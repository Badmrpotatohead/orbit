// ============================================================
// Orbit — Whisper STT relay + metering tests (Phase 7b.1 — #2271)
// ============================================================
// Run via: node --test src/whisper-stt.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasOpenAIByokKey,
  resolveWhisperApiKey,
  relayWhisperTranscription,
  transcribeWhisperSession,
  reconcileWhisperUsage,
  getWhisperUsageForDisplay,
  MAX_WHISPER_AUDIO_BYTES,
  WHISPER_RELAY_TIMEOUT_MS,
  _setTestHooks,
  _resetTestHooks,
} from './whisper-stt.js';

// ── helpers ──────────────────────────────────────────────────────────────────

/** Build a vault getSecret stub from a name→value map. */
function vault(map) {
  return (name) => (Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null);
}

/** Build a fake fetch Response. */
function fakeResponse({ ok = true, status = 200, body = {} }) {
  return { ok, status, json: async () => body };
}

const SMALL_AUDIO = Buffer.from('fake-webm-audio-bytes');

function baseHooks(over = {}) {
  return {
    isVaultInitialized: () => true,
    getSecret: vault({ 'sivants-jwt': 'jwt-token' }),
    getMonthlyWhisperMinutes: () => ({ minutesUsed: 0, minutesAllowed: 120 }),
    insertSttUsage: () => {},
    fetch: async () => fakeResponse({ body: { text: 'hello world', durationSeconds: 3 } }),
    ...over,
  };
}

// ── constants ────────────────────────────────────────────────────────────────

test('constants — 25MB cap and a relay timeout of at least 20s', () => {
  assert.equal(MAX_WHISPER_AUDIO_BYTES, 25 * 1024 * 1024);
  assert.ok(WHISPER_RELAY_TIMEOUT_MS >= 20_000, 'relay timeout must be >= 20s');
});

// ── BYOK key resolution ──────────────────────────────────────────────────────

test('hasOpenAIByokKey — true only when a non-empty openai key is in the vault', () => {
  _setTestHooks(baseHooks({ getSecret: vault({ openai: 'sk-abc123' }) }));
  assert.equal(hasOpenAIByokKey(), true);

  _setTestHooks(baseHooks({ getSecret: vault({ openai: '   ' }) }));
  assert.equal(hasOpenAIByokKey(), false);

  _setTestHooks(baseHooks({ getSecret: vault({}) }));
  assert.equal(hasOpenAIByokKey(), false);

  _setTestHooks(baseHooks({ isVaultInitialized: () => false }));
  assert.equal(hasOpenAIByokKey(), false);
  _resetTestHooks();
});

test('resolveWhisperApiKey — byok when present, subscription otherwise', () => {
  _setTestHooks(baseHooks({ getSecret: vault({ openai: 'sk-abc123' }) }));
  assert.deepEqual(resolveWhisperApiKey(), { key: 'sk-abc123', source: 'byok' });

  _setTestHooks(baseHooks({ getSecret: vault({}) }));
  assert.deepEqual(resolveWhisperApiKey(), { key: null, source: 'subscription' });
  _resetTestHooks();
});

// ── relay client ─────────────────────────────────────────────────────────────

test('relayWhisperTranscription — no subscription jwt returns upstream_unavailable', async () => {
  _setTestHooks(baseHooks({ getSecret: vault({}) }));
  const r = await relayWhisperTranscription({
    audio: SMALL_AUDIO, sessionId: 'vs_1', useByokKey: false,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'upstream_unavailable');
  _resetTestHooks();
});

test('relayWhisperTranscription — 404 (endpoint not live) maps to upstream_unavailable', async () => {
  _setTestHooks(baseHooks({
    fetch: async () => fakeResponse({ ok: false, status: 404, body: null }),
  }));
  const r = await relayWhisperTranscription({
    audio: SMALL_AUDIO, sessionId: 'vs_1', useByokKey: false,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'upstream_unavailable');
  _resetTestHooks();
});

test('relayWhisperTranscription — 200 with error field is surfaced verbatim', async () => {
  _setTestHooks(baseHooks({
    fetch: async () => fakeResponse({
      body: { error: 'quota_exceeded', minutesUsed: 120, minutesAllowed: 120 },
    }),
  }));
  const r = await relayWhisperTranscription({
    audio: SMALL_AUDIO, sessionId: 'vs_1', useByokKey: false,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'quota_exceeded');
  assert.equal(r.minutesUsed, 120);
  _resetTestHooks();
});

test('relayWhisperTranscription — successful transcription returns text + duration', async () => {
  _setTestHooks(baseHooks({
    fetch: async () => fakeResponse({ body: { text: 'transcribed text', durationSeconds: 4.2 } }),
  }));
  const r = await relayWhisperTranscription({
    audio: SMALL_AUDIO, sessionId: 'vs_1', useByokKey: false,
  });
  assert.equal(r.ok, true);
  assert.equal(r.text, 'transcribed text');
  assert.equal(r.durationSeconds, 4.2);
  _resetTestHooks();
});

test('relayWhisperTranscription — a timeout maps to upstream_unavailable', async () => {
  _setTestHooks(baseHooks({
    fetch: async () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; },
  }));
  const r = await relayWhisperTranscription({
    audio: SMALL_AUDIO, sessionId: 'vs_1', useByokKey: false,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'upstream_unavailable');
  _resetTestHooks();
});

// ── transcribeWhisperSession — audio validation ──────────────────────────────

test('transcribeWhisperSession — missing audio Buffer returns invalid_audio', async () => {
  let fetched = false;
  _setTestHooks(baseHooks({ fetch: async () => { fetched = true; return fakeResponse({}); } }));
  const env = await transcribeWhisperSession({ sessionId: 'vs_1', audio: null });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'invalid_audio');
  assert.equal(fetched, false, 'must not relay when audio is missing');
  _resetTestHooks();
});

test('transcribeWhisperSession — an empty object (serialized Blob) is rejected', async () => {
  _setTestHooks(baseHooks());
  // A Blob that lost its bytes over transport arrives as {} — not a Buffer.
  const env = await transcribeWhisperSession({ sessionId: 'vs_1', audio: {} });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'invalid_audio');
  _resetTestHooks();
});

test('transcribeWhisperSession — audio over 25MB returns invalid_audio', async () => {
  _setTestHooks(baseHooks());
  const tooBig = Buffer.alloc(MAX_WHISPER_AUDIO_BYTES + 1);
  const env = await transcribeWhisperSession({ sessionId: 'vs_1', audio: tooBig });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'invalid_audio');
  _resetTestHooks();
});

// ── transcribeWhisperSession — quota pre-flight ──────────────────────────────

test('transcribeWhisperSession — quota exhausted + no BYOK skips the relay entirely', async () => {
  let fetched = false;
  _setTestHooks(baseHooks({
    getSecret: vault({ 'sivants-jwt': 'jwt-token' }), // no openai key → no BYOK
    getMonthlyWhisperMinutes: () => ({ minutesUsed: 120, minutesAllowed: 120 }),
    fetch: async () => { fetched = true; return fakeResponse({}); },
  }));
  const env = await transcribeWhisperSession({ sessionId: 'vs_1', audio: SMALL_AUDIO });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'whisper_quota_exceeded');
  assert.equal(fetched, false, 'quota check must precede the relay call');
  _resetTestHooks();
});

test('transcribeWhisperSession — quota exhausted but BYOK present proceeds to relay', async () => {
  let fetched = false;
  _setTestHooks(baseHooks({
    getSecret: vault({ 'sivants-jwt': 'jwt-token', openai: 'sk-byok' }),
    getMonthlyWhisperMinutes: () => ({ minutesUsed: 120, minutesAllowed: 120 }),
    fetch: async () => { fetched = true; return fakeResponse({ body: { text: 'ok', durationSeconds: 1 } }); },
  }));
  const env = await transcribeWhisperSession({ sessionId: 'vs_1', audio: SMALL_AUDIO });
  assert.equal(env.status, 'ok');
  assert.equal(fetched, true, 'BYOK key bypasses the subscription cap');
  _resetTestHooks();
});

// ── transcribeWhisperSession — relay error mapping ───────────────────────────

test('transcribeWhisperSession — relay quota_exceeded maps to whisper_quota_exceeded', async () => {
  _setTestHooks(baseHooks({
    fetch: async () => fakeResponse({ body: { error: 'quota_exceeded' } }),
  }));
  const env = await transcribeWhisperSession({ sessionId: 'vs_1', audio: SMALL_AUDIO });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'whisper_quota_exceeded');
  _resetTestHooks();
});

test('transcribeWhisperSession — relay upstream_unavailable maps to whisper_unavailable', async () => {
  _setTestHooks(baseHooks({
    fetch: async () => fakeResponse({ ok: false, status: 503, body: { error: 'upstream_unavailable' } }),
  }));
  const env = await transcribeWhisperSession({ sessionId: 'vs_1', audio: SMALL_AUDIO });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'whisper_unavailable');
  _resetTestHooks();
});

test('transcribeWhisperSession — relay invalid_audio maps to invalid_audio', async () => {
  _setTestHooks(baseHooks({
    fetch: async () => fakeResponse({ body: { error: 'invalid_audio' } }),
  }));
  const env = await transcribeWhisperSession({ sessionId: 'vs_1', audio: SMALL_AUDIO });
  assert.equal(env.status, 'failed_recoverable');
  assert.equal(env.reason, 'invalid_audio');
  _resetTestHooks();
});

// ── transcribeWhisperSession — success path ──────────────────────────────────

test('transcribeWhisperSession — subscription success records a whisper-subscription row', async () => {
  const rows = [];
  _setTestHooks(baseHooks({
    insertSttUsage: (r) => rows.push(r),
    fetch: async () => fakeResponse({ body: { text: 'meeting notes', durationSeconds: 5 } }),
  }));
  const env = await transcribeWhisperSession({
    sessionId: 'vs_abc', audio: SMALL_AUDIO, sessionDurationMs: 6000,
  });
  assert.equal(env.status, 'ok');
  assert.equal(env.data.transcribedText, 'meeting notes');
  assert.equal(env.data.provider, 'whisper');
  assert.equal(env.data.byokUsed, false);
  assert.equal(env.data.durationMs, 6000);
  assert.equal(env.summary, 'Transcribed via Whisper');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, 'whisper-subscription');
  assert.equal(rows[0].durationSeconds, 5);
  assert.equal(rows[0].byokUsed, false);
  _resetTestHooks();
});

test('transcribeWhisperSession — BYOK success records a whisper-byok row', async () => {
  const rows = [];
  _setTestHooks(baseHooks({
    getSecret: vault({ 'sivants-jwt': 'jwt-token', openai: 'sk-byok' }),
    insertSttUsage: (r) => rows.push(r),
    fetch: async () => fakeResponse({ body: { text: 'byok transcript', durationSeconds: 2 } }),
  }));
  const env = await transcribeWhisperSession({ sessionId: 'vs_byok', audio: SMALL_AUDIO });
  assert.equal(env.status, 'ok');
  assert.equal(env.data.byokUsed, true);
  assert.equal(rows[0].provider, 'whisper-byok');
  assert.equal(rows[0].byokUsed, true);
  _resetTestHooks();
});

// ── reconciliation stub ──────────────────────────────────────────────────────

test('reconcileWhisperUsage — stub returns null until sivants-api ships /stt/usage', async () => {
  assert.equal(await reconcileWhisperUsage(), null);
});

// ── getWhisperUsageForDisplay — Phase 7e (#2281) ─────────────────────────────

test('getWhisperUsageForDisplay — falls back to the local cache while sivants-api /stt/usage is absent', async () => {
  _setTestHooks(baseHooks({
    getMonthlyWhisperMinutes: () => ({ minutesUsed: 73, minutesAllowed: 120 }),
  }));
  const usage = await getWhisperUsageForDisplay();
  assert.equal(usage.minutesUsed, 73);
  assert.equal(usage.minutesAllowed, 120);
  assert.equal(usage.source, 'local');
  _resetTestHooks();
});
