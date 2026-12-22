// ============================================================
// Orbit — Apollo Voice: ElevenLabs TTS relay + streaming (Phase 7c — #2275)
// ============================================================
// Server-side infrastructure for spoken Apollo output:
//  - ElevenLabs BYOK key resolution from the Vault
//  - the sivants-api POST /tts/elevenlabs relay client (audio stream proxy)
//  - synthesizeSpeech(): the speakResponse-binding orchestration
//  - a per-session stream registry the local /api/apollo/tts/stream endpoint
//    drains to the renderer, plus barge-in cancellation
//
// Audio is NEVER buffered server-side. relayElevenLabsTts() returns the live
// ReadableStream from the relay; registerTtsStream() parks it under the voice
// sessionId; beginServingTtsStream() converts it to a Node stream the GET route
// pipes straight to the renderer. The speakResponse envelope carries an
// audioStreamUrl, not an audio Buffer.
//
// RELAY STATUS: as of Phase 7c the sivants-api POST /tts/elevenlabs endpoint
// does NOT exist yet (sivants-api is a separate repo). Until it ships,
// relayElevenLabsTts() returns upstream_unavailable and the speakResponse
// binding returns a failed_recoverable envelope so the client degrades to
// OS-native TTS. See COMPLETION_LOG.md #2275.
//
// RELAY CONTRACT (for sivants-api implementation):
//   POST /tts/elevenlabs  Authorization: Bearer <sivants-jwt>
//   Body: { text, voice_id, model_id, session_id, use_byok_key, byok_key? }
//   Success: streams audio/mpeg directly from ElevenLabs (no server-side
//            buffering). The relay MUST withhold the audio/mpeg response
//            headers until it has confirmed the first audio byte from
//            ElevenLabs (≤10s) — Orbit's 10s fetch timeout governs time to
//            first audio byte via the response-headers handshake.
//   Error:   JSON body { error: 'quota_exhausted' | 'upstream_unavailable'
//            | 'invalid_text' }. Dedupes on session_id for 5 minutes.

import { Readable } from 'node:stream';
import { ok, failedRecoverable } from './apollo/envelope.js';
import { loadConfig } from './config.js';
import { getSecret, isVaultInitialized } from './vault.js';
import { log } from './logger.js';

const SIVANTS_API_URL = process.env.SIVANTS_API_URL || 'https://api.sivants.com';

/** Apollo's voice — James, Professional British Male. Hardcoded for Phase 7c;
 *  the voice picker UI arrives in 7e. Do NOT use Ember's voice. */
export const APOLLO_VOICE_ID = 'lUTamkMw7gOzZbFIwmq4';
/** Apollo's pirate personality voice. */
export const APOLLO_VOICE_ID_PIRATE = 'PPzYpIqttlTYA83688JI';
/** ElevenLabs synthesis model — low-latency turbo. */
export const ELEVENLABS_MODEL_ID = 'eleven_turbo_v2_5';
/** Relay timeout to first audio byte (response-headers handshake). */
export const TTS_RELAY_TIMEOUT_MS = 10_000;
/** Registered-but-undrained streams are evicted after this window. */
export const TTS_STREAM_TTL_MS = 5 * 60 * 1000;

// ── Plain-English summaries (surfaced to the user) ───────────────────────────
const QUOTA_SUMMARY =
  'Monthly voice allocation used. Switching to system voice.';
const UNAVAILABLE_SUMMARY =
  'Voice service unavailable. Switching to system voice.';
const NO_TEXT_SUMMARY = 'Nothing to speak.';

// ---------------------------------------------------------------------------
// Test injection seams — mirrors src/whisper-stt.js. Production never touches
// _setTestHooks; it uses the defaults wired below.
// ---------------------------------------------------------------------------

const _deps = {
  loadConfig,
  getSecret,
  isVaultInitialized,
  fetch: (...a) => fetch(...a),
};

/** Test-only — override one or more external dependencies. */
export function _setTestHooks(overrides = {}) {
  Object.assign(_deps, overrides);
}
/** Test-only — restore the real external dependencies. */
export function _resetTestHooks() {
  _deps.loadConfig = loadConfig;
  _deps.getSecret = getSecret;
  _deps.isVaultInitialized = isVaultInitialized;
  _deps.fetch = (...a) => fetch(...a);
}

// ---------------------------------------------------------------------------
// Vault helpers
// ---------------------------------------------------------------------------

function getSivantsJwt() {
  try {
    if (!_deps.isVaultInitialized()) return null;
    return _deps.getSecret('sivants-jwt') || null;
  } catch {
    return null;
  }
}

function getApolloVoiceId() {
  try {
    return _deps.loadConfig()?.settings?.apolloPersonality === 'pirate'
      ? APOLLO_VOICE_ID_PIRATE
      : APOLLO_VOICE_ID;
  } catch {
    return APOLLO_VOICE_ID;
  }
}

/**
 * True if the user has supplied their own ElevenLabs API key in the Vault. A
 * BYOK key bypasses the subscription voice allocation entirely. Mirrors
 * hasOpenAIByokKey from Phase 7b.1 (src/whisper-stt.js).
 * @param {string|null} [_userId] reserved — Orbit's Vault is a single-user store
 * @returns {boolean}
 */
export function hasElevenLabsByokKey(_userId = null) {
  try {
    if (!_deps.isVaultInitialized()) return false;
    const key = _deps.getSecret('elevenlabs');
    return typeof key === 'string' && key.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * True if ElevenLabs TTS can be used — either via a Sivants subscription JWT
 * or via a BYOK ElevenLabs key. Used by the voice settings panel to show a
 * "System voice fallback active" badge when neither is present.
 * @param {string|null} [userId]
 * @returns {boolean}
 */
export function isElevenLabsAvailable(userId = null) {
  return !!getSivantsJwt() || hasElevenLabsByokKey(userId);
}

/**
 * Decide which ElevenLabs key the TTS relay should use.
 *  - BYOK present → { key, source: 'byok' }
 *  - BYOK absent  → { key: null, source: 'subscription' }
 *                   (the relay uses the Sivants subscription key server-side)
 * @param {string|null} [userId]
 * @returns {{ key: string|null, source: 'byok'|'subscription' }}
 */
export function resolveElevenLabsApiKey(userId = null) {
  if (hasElevenLabsByokKey(userId)) {
    try {
      const key = _deps.getSecret('elevenlabs');
      if (typeof key === 'string' && key.trim()) {
        return { key: key.trim(), source: 'byok' };
      }
    } catch { /* fall through to subscription */ }
  }
  return { key: null, source: 'subscription' };
}

// ---------------------------------------------------------------------------
// sivants-api /tts/elevenlabs relay client
// ---------------------------------------------------------------------------

/**
 * POST the response text to the sivants-api ElevenLabs relay and begin
 * streaming the audio. The audio body is NOT consumed here — the live
 * ReadableStream is handed back so registerTtsStream() can park it.
 *
 * @param {{ text: string, sessionId: string, useByokKey: boolean,
 *           byokKey?: string|null }} args
 * @returns {Promise<{ ok: true, stream: ReadableStream, abortController: AbortController }
 *   | { ok: false, error: string }>}
 */
export async function relayElevenLabsTts({ text, sessionId, useByokKey, byokKey }) {
  const jwt = getSivantsJwt();
  if (!jwt) {
    // No subscription token — the relay cannot authenticate the request.
    return { ok: false, error: 'upstream_unavailable' };
  }
  // One controller governs both the time-to-first-byte timeout AND barge-in:
  // aborting it cancels the in-flight ElevenLabs stream at every layer.
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), TTS_RELAY_TIMEOUT_MS);
  try {
    const body = {
      text,
      voice_id: getApolloVoiceId(),
      model_id: ELEVENLABS_MODEL_ID,
      session_id: sessionId,            // relay dedupes on this for 5 min
      use_byok_key: !!useByokKey,
    };
    if (useByokKey && byokKey) body.byok_key = byokKey;

    const res = await _deps.fetch(`${SIVANTS_API_URL}/tts/elevenlabs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: abortController.signal,
    });

    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();

    // Error path — non-2xx, or a JSON error body in place of the audio stream.
    if (!res.ok || contentType.includes('application/json')) {
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      clearTimeout(timeout);
      return { ok: false, error: (data && data.error) || 'upstream_unavailable' };
    }
    // Audio stream path — headers arrived inside the timeout window, so the
    // first audio byte is imminent. Hand the live stream + controller back;
    // the stream registry owns its lifetime from here.
    if (!res.body) {
      clearTimeout(timeout);
      return { ok: false, error: 'upstream_unavailable' };
    }
    clearTimeout(timeout);
    return { ok: true, stream: res.body, abortController };
  } catch (err) {
    clearTimeout(timeout);
    const reason = (err?.name === 'AbortError' || err?.name === 'TimeoutError')
      ? 'timeout' : (err?.message || 'network_error');
    log(`[apollo-voice] tts-relay-error session=${sessionId} reason=${reason}`);
    return { ok: false, error: 'upstream_unavailable' };
  }
}

// ---------------------------------------------------------------------------
// Per-session TTS stream registry
// ---------------------------------------------------------------------------
// sessionId → {
//   webStream, abortController, charCount, byokUsed, provider,
//   createdAt, servedAt, evictTimer, logged
// }

const _ttsStreams = new Map();

/** Park a live relay stream under a voice sessionId. Replaces (and aborts) any
 *  existing registration for the same id — latest synthesis wins. */
function registerTtsStream(sessionId, { webStream, abortController, charCount, byokUsed }) {
  const existing = _ttsStreams.get(sessionId);
  if (existing) disposeTtsStream(sessionId);
  const entry = {
    webStream,
    abortController,
    charCount: Number(charCount) || 0,
    byokUsed: !!byokUsed,
    provider: 'elevenlabs',
    createdAt: Date.now(),
    servedAt: null,
    nodeStream: null,
    logged: false,
    evictTimer: setTimeout(() => disposeTtsStream(sessionId), TTS_STREAM_TTL_MS),
  };
  if (entry.evictTimer && typeof entry.evictTimer.unref === 'function') entry.evictTimer.unref();
  _ttsStreams.set(sessionId, entry);
}

/** Lookup — used by the GET/DELETE routes and tests. */
export function getTtsStreamEntry(sessionId) {
  return _ttsStreams.get(sessionId) || null;
}

/**
 * Begin draining a registered stream to the renderer. Converts the web stream
 * to a Node Readable the Express route can pipe. Returns null when the session
 * is unknown or already being served.
 * @param {string} sessionId
 * @returns {Readable|null}
 */
export function beginServingTtsStream(sessionId) {
  const entry = _ttsStreams.get(sessionId);
  if (!entry || entry.nodeStream || !entry.webStream) return null;
  entry.servedAt = Date.now();
  try {
    entry.nodeStream = Readable.fromWeb(entry.webStream);
  } catch {
    disposeTtsStream(sessionId);
    return null;
  }
  return entry.nodeStream;
}

/** Emit the completion audit line for a stream that ended (naturally or via a
 *  non-barge-in stop). Idempotent — the first finish/cancel wins. */
export function finishTtsStream(sessionId) {
  const entry = _ttsStreams.get(sessionId);
  if (!entry) return;
  if (!entry.logged) {
    entry.logged = true;
    const duration = entry.servedAt ? (Date.now() - entry.servedAt) / 1000 : 0;
    const tag = entry.byokUsed ? 'speakResponse-byok' : 'speakResponse';
    log(`[apollo-voice] ${tag} session=${sessionId} chars=${entry.charCount} ` +
        `provider=${entry.provider} duration=${duration.toFixed(1)}s byok=${entry.byokUsed}`);
  }
  disposeTtsStream(sessionId);
}

/**
 * Cancel a stream. On barge-in, emits the barge-in audit line with the actual
 * played duration; otherwise emits the normal completion line. Aborts the
 * upstream ElevenLabs stream. Idempotent. Returns true if the session existed.
 * @param {string} sessionId
 * @param {{ bargeIn?: boolean, played?: number|null, total?: number|null }} [opts]
 * @returns {boolean}
 */
export function cancelTtsStream(sessionId, opts = {}) {
  const entry = _ttsStreams.get(sessionId);
  if (!entry) return false;
  const { bargeIn = false, played = null, total = null } = opts || {};
  if (!entry.logged) {
    entry.logged = true;
    // Server-side played duration is the authoritative fallback; the client's
    // audio.currentTime (passed as `played`) is preferred when present.
    const serverPlayed = entry.servedAt ? (Date.now() - entry.servedAt) / 1000 : 0;
    const playedS = Number.isFinite(played) && played >= 0 ? played : serverPlayed;
    if (bargeIn) {
      const ofS = Number.isFinite(total) && total > 0 ? `${total.toFixed(1)}s` : 'unknown';
      log(`[apollo-voice] speakResponse-barge-in session=${sessionId} ` +
          `played=${playedS.toFixed(1)}s of=${ofS} barge_in=true`);
    } else {
      const tag = entry.byokUsed ? 'speakResponse-byok' : 'speakResponse';
      log(`[apollo-voice] ${tag} session=${sessionId} chars=${entry.charCount} ` +
          `provider=${entry.provider} duration=${playedS.toFixed(1)}s byok=${entry.byokUsed}`);
    }
  }
  disposeTtsStream(sessionId);
  return true;
}

/** Silent cleanup — aborts the upstream stream, clears timers, frees the slot.
 *  Idempotent. */
export function disposeTtsStream(sessionId) {
  const entry = _ttsStreams.get(sessionId);
  if (!entry) return;
  _ttsStreams.delete(sessionId);
  if (entry.evictTimer) { clearTimeout(entry.evictTimer); entry.evictTimer = null; }
  try { entry.abortController?.abort(); } catch { /* already aborted */ }
  try { entry.nodeStream?.destroy(); } catch { /* already destroyed */ }
}

/** Test-only — registry snapshot. */
export function _getTtsStreamState() {
  return { count: _ttsStreams.size, sessions: Array.from(_ttsStreams.keys()) };
}
/** Test-only — drop every registered stream. */
export function _resetTtsStreams() {
  for (const sid of Array.from(_ttsStreams.keys())) disposeTtsStream(sid);
}

// ---------------------------------------------------------------------------
// speakResponse orchestration
// ---------------------------------------------------------------------------

/**
 * Synthesize Apollo's spoken response. Resolves the ElevenLabs key source,
 * relays to sivants-api, parks the audio stream under the voice sessionId, and
 * returns a ServiceResult envelope carrying an audioStreamUrl (never an audio
 * Buffer). The caller decides verbosity — this synthesizes the `text` it gets.
 *
 * @param {{ text: string, sessionId: string, userId?: string|null }} args
 * @returns {Promise<import('./apollo/envelope.js').ServiceResult>}
 */
export async function synthesizeSpeech({ text, sessionId, userId = null }) {
  const sid = sessionId || 'unknown';
  const trimmed = typeof text === 'string' ? text.trim() : '';

  // ── Step 7 — empty text never reaches the relay ──────────────────────────
  if (!trimmed) {
    log(`[apollo-voice] speakResponse-fallback session=${sid} reason=no_text provider=os-native`);
    return failedRecoverable('no_text', NO_TEXT_SUMMARY);
  }

  // ── Step 1 — resolve key source ──────────────────────────────────────────
  const { key: byokKey, source } = resolveElevenLabsApiKey(userId);
  const useByokKey = source === 'byok';

  // ── Step 2 — relay to sivants-api, begin streaming ───────────────────────
  const relay = await relayElevenLabsTts({
    text: trimmed, sessionId: sid, useByokKey, byokKey,
  });

  // ── Step 5 — quota exhausted (authoritative, from the relay) ─────────────
  if (!relay.ok && relay.error === 'quota_exhausted') {
    log(`[apollo-voice] speakResponse-fallback session=${sid} reason=quota_exhausted provider=os-native`);
    return failedRecoverable('elevenlabs_quota', QUOTA_SUMMARY);
  }
  // ── Step 6 — upstream unavailable / timeout / invalid_text / unknown ─────
  if (!relay.ok) {
    log(`[apollo-voice] speakResponse-fallback session=${sid} reason=elevenlabs_unavailable provider=os-native`);
    return failedRecoverable('elevenlabs_unavailable', UNAVAILABLE_SUMMARY);
  }

  // ── Steps 3 & 4 — park the stream, return immediately with the URL ───────
  registerTtsStream(sid, {
    webStream: relay.stream,
    abortController: relay.abortController,
    charCount: trimmed.length,
    byokUsed: useByokKey,
  });

  return ok(
    {
      sessionId: sid,
      audioStreamUrl: `/api/apollo/tts/stream?sessionId=${encodeURIComponent(sid)}`,
      provider: 'elevenlabs',
      byokUsed: useByokKey,
    },
    'Speaking response',
  );
}
