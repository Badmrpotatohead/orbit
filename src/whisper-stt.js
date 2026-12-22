// ============================================================
// Orbit — Apollo Voice: Whisper STT relay + metering (Phase 7b.1 — #2271)
// ============================================================
// Server-side infrastructure for OpenAI Whisper speech-to-text:
//  - BYOK OpenAI key resolution from the Vault
//  - the sivants-api POST /stt/whisper relay client
//  - transcribeWhisperSession(): the orchestration the stopVoiceListening
//    binding (src/apollo/bindings/voice.js) calls when sttProvider === 'whisper'
//
// sivants-api is the AUTHORITATIVE source of truth for the 120 min/month
// subscription quota. Orbit's stt_usage table (queue.js) is a local cache for
// UI display and an advisory pre-flight check only — the relay independently
// enforces quota and can return { error: 'quota_exceeded' } regardless of what
// the local count says.
//
// RELAY STATUS: as of Phase 7b.1 the sivants-api POST /stt/whisper and
// GET /stt/usage endpoints do NOT exist yet (sivants-api is a separate repo).
// Until they ship, relayWhisperTranscription() returns upstream_unavailable and
// transcription degrades gracefully to a failed_recoverable envelope. See
// COMPLETION_LOG.md #2271.

import { ok, failedRecoverable } from './apollo/envelope.js';
import { getSecret, isVaultInitialized } from './vault.js';
import { getMonthlyWhisperMinutes, insertSttUsage } from './queue.js';
import { log } from './logger.js';

const SIVANTS_API_URL = process.env.SIVANTS_API_URL || 'https://api.sivants.com';

/** OpenAI Whisper hard limit — reject larger audio before sending. */
export const MAX_WHISPER_AUDIO_BYTES = 25 * 1024 * 1024; // 25MB
/** Relay timeout — must be >= 20s per the Phase 7b.1 spec. */
export const WHISPER_RELAY_TIMEOUT_MS = 20_000;
/** Language sent to Whisper — ISO-639-1. NOT 'en-US'. */
const WHISPER_LANGUAGE = 'en';

// ── Plain-English summaries (spoken/displayed to the user) ────────────────────
const QUOTA_EXCEEDED_SUMMARY =
  "You've used your 120 minutes of high-quality voice transcription for this " +
  "month. We've switched to basic voice transcription. You can add your own " +
  "OpenAI key in settings for unlimited high-quality transcription.";
const UNAVAILABLE_SUMMARY =
  'Voice transcription is slow right now — using basic transcription instead.';
const INVALID_AUDIO_SUMMARY =
  'Audio could not be transcribed — try again';

// ---------------------------------------------------------------------------
// Test injection seams
// ---------------------------------------------------------------------------
// External dependencies route through a mutable _deps object so unit tests can
// run without a real Vault, a real queue.db, or a network call. Production code
// never touches _setTestHooks — it uses the defaults wired below.

const _deps = {
  getSecret,
  isVaultInitialized,
  getMonthlyWhisperMinutes,
  insertSttUsage,
  fetch: (...a) => fetch(...a),
};

/** Test-only — override one or more external dependencies. */
export function _setTestHooks(overrides = {}) {
  Object.assign(_deps, overrides);
}
/** Test-only — restore the real external dependencies. */
export function _resetTestHooks() {
  _deps.getSecret = getSecret;
  _deps.isVaultInitialized = isVaultInitialized;
  _deps.getMonthlyWhisperMinutes = getMonthlyWhisperMinutes;
  _deps.insertSttUsage = insertSttUsage;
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

/**
 * True if the user has supplied their own OpenAI API key in the Vault. A BYOK
 * key bypasses the 120 min/month subscription cap entirely. Separate concern
 * from key retrieval — reusable for TTS in Phase 7c.
 * @param {string|null} [_userId] reserved — Orbit's Vault is a single-user store
 * @returns {boolean}
 */
export function hasOpenAIByokKey(_userId = null) {
  try {
    if (!_deps.isVaultInitialized()) return false;
    const key = _deps.getSecret('openai');
    return typeof key === 'string' && key.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Decide which OpenAI key the Whisper relay should use.
 *  - BYOK present → { key, source: 'byok' }
 *  - BYOK absent  → { key: null, source: 'subscription' }
 *                   (the relay uses the Sivants subscription key server-side)
 * @param {string|null} [userId]
 * @returns {{ key: string|null, source: 'byok'|'subscription' }}
 */
export function resolveWhisperApiKey(userId = null) {
  if (hasOpenAIByokKey(userId)) {
    try {
      const key = _deps.getSecret('openai');
      if (typeof key === 'string' && key.trim()) {
        return { key: key.trim(), source: 'byok' };
      }
    } catch { /* fall through to subscription */ }
  }
  return { key: null, source: 'subscription' };
}

// ---------------------------------------------------------------------------
// sivants-api /stt/whisper relay client
// ---------------------------------------------------------------------------

/**
 * Map a client capture mime type to the { type, ext } pair forwarded to the
 * sivants-api Whisper relay. Defaults to webm/opus when the caller did not
 * specify — Android Chrome and desktop. iOS Safari has no webm support and
 * sends audio/mp4 (Phase 7f, #2288).
 * @param {string|null|undefined} mimeType
 * @returns {{ type: string, ext: string }}
 */
function _whisperAudioFormat(mimeType) {
  const m = String(mimeType || '').toLowerCase();
  if (m.includes('mp4')) return { type: 'audio/mp4', ext: 'mp4' };
  if (m.includes('aac')) return { type: 'audio/aac', ext: 'aac' };
  if (m.includes('wav')) return { type: 'audio/wav', ext: 'wav' };
  if (m.includes('mpeg') || m.includes('mp3')) return { type: 'audio/mpeg', ext: 'mp3' };
  if (m.includes('ogg')) return { type: 'audio/ogg', ext: 'ogg' };
  return { type: 'audio/webm', ext: 'webm' };
}

/**
 * POST captured audio to the sivants-api Whisper relay. The relay deduplicates
 * on session_id for 5 minutes so a client retry never double-bills OpenAI.
 *
 * @param {{ audio: Buffer, sessionId: string, useByokKey: boolean,
 *           byokKey?: string|null, mimeType?: string|null }} args
 * @returns {Promise<{ ok: true, text: string, durationSeconds: number }
 *   | { ok: false, error: string, minutesUsed?: number, minutesAllowed?: number }>}
 */
export async function relayWhisperTranscription({ audio, sessionId, useByokKey, byokKey, mimeType }) {
  const jwt = getSivantsJwt();
  if (!jwt) {
    // No subscription token — the relay cannot authenticate the request.
    return { ok: false, error: 'upstream_unavailable' };
  }
  try {
    const fd = new FormData();
    // #2288 (Phase 7f) — forward the REAL capture format so iOS Safari audio
    // (audio/mp4 — iOS has no webm support) is not mislabelled as webm. Android
    // + desktop still send webm/opus; wav/aac are also accepted. The Blob
    // wrapper is required so undici emits a file part.
    const fmt = _whisperAudioFormat(mimeType);
    fd.append('audio', new Blob([audio], { type: fmt.type }), `${sessionId}.${fmt.ext}`);
    fd.append('language', WHISPER_LANGUAGE);          // 'en' — ISO-639-1, never 'en-US'
    fd.append('session_id', sessionId);               // relay dedupes on this for 5 min
    fd.append('use_byok_key', String(!!useByokKey));
    if (useByokKey && byokKey) fd.append('byok_key', byokKey);

    const res = await _deps.fetch(`${SIVANTS_API_URL}/stt/whisper`, {
      method: 'POST',
      // No Content-Type header — fetch sets the multipart boundary itself.
      headers: { Authorization: `Bearer ${jwt}` },
      body: fd,
      signal: AbortSignal.timeout(WHISPER_RELAY_TIMEOUT_MS),
    });

    let data = null;
    try { data = await res.json(); } catch { data = null; }

    // Non-2xx (404 included — the endpoint is not live yet) or unparseable body.
    if (!res.ok || !data) {
      return {
        ok: false,
        error: (data && data.error) || 'upstream_unavailable',
        minutesUsed: data?.minutesUsed,
        minutesAllowed: data?.minutesAllowed,
      };
    }
    // 2xx with an explicit error field (quota_exceeded / invalid_audio / ...).
    if (data.error) {
      return {
        ok: false,
        error: data.error,
        minutesUsed: data.minutesUsed,
        minutesAllowed: data.minutesAllowed,
      };
    }
    if (typeof data.text !== 'string') {
      return { ok: false, error: 'invalid_audio' };
    }
    return {
      ok: true,
      text: data.text,
      durationSeconds: Number.isFinite(data.durationSeconds) ? data.durationSeconds : 0,
    };
  } catch (err) {
    // AbortError/TimeoutError (relay > 20s) and network failures both degrade
    // to upstream_unavailable so the caller can fall back to Web Speech.
    const reason = err?.name === 'TimeoutError' ? 'timeout' : (err?.message || 'network_error');
    log(`[apollo-voice] whisper-relay-error session=${sessionId} reason=${reason}`);
    return { ok: false, error: 'upstream_unavailable' };
  }
}

// ---------------------------------------------------------------------------
// Transcription orchestration (the stopVoiceListening Whisper path)
// ---------------------------------------------------------------------------

/**
 * Orchestrate a Whisper transcription for one stopVoiceListening call. Returns
 * a ServiceResult envelope. Steps: validate audio → advisory quota pre-flight
 * (queries stt_usage) → resolve key source → relay → record usage → map
 * errors. The stopVoiceListening binding calls this when sttProvider is
 * 'whisper'; the contract is: envelope data.transcribedText is a string in
 * Whisper mode (null = Web Speech mode).
 *
 * @param {{ sessionId: string, audio: Buffer|null, userId?: string|null,
 *           sessionDurationMs?: number }} args
 * @returns {Promise<import('./apollo/envelope.js').ServiceResult>}
 */
export async function transcribeWhisperSession({
  sessionId, audio, userId = null, sessionDurationMs = 0, mimeType = null,
}) {
  const sid = sessionId || 'unknown';

  // ── Step 5.1 — audio must be a non-empty Buffer. A serialized Blob arrives
  // as an empty object and never survives transport — guard against it. ──────
  if (!Buffer.isBuffer(audio) || audio.length === 0) {
    log(`[apollo-voice] whisper-invalid-audio session=${sid} reason=empty_or_non_buffer`);
    return failedRecoverable('invalid_audio', INVALID_AUDIO_SUMMARY);
  }
  if (audio.length > MAX_WHISPER_AUDIO_BYTES) {
    log(`[apollo-voice] whisper-invalid-audio session=${sid} reason=over_25mb bytes=${audio.length}`);
    return failedRecoverable('invalid_audio', INVALID_AUDIO_SUMMARY);
  }

  // ── Step 5.2 — advisory quota pre-flight. getMonthlyWhisperMinutes() queries
  // stt_usage; this MUST run before every relay call. The relay is still the
  // authoritative gate — this only avoids a doomed round-trip. ───────────────
  const byok = hasOpenAIByokKey(userId);
  const { minutesUsed, minutesAllowed } = _deps.getMonthlyWhisperMinutes(userId);
  if (minutesUsed >= minutesAllowed && !byok) {
    log(`[apollo-voice] whisper-quota-exceeded session=${sid} minutesUsed=${minutesUsed}`);
    return failedRecoverable('whisper_quota_exceeded', QUOTA_EXCEEDED_SUMMARY);
  }

  // ── Step 5.3 — resolve key source ─────────────────────────────────────────
  const { key: byokKey, source } = resolveWhisperApiKey(userId);
  const useByokKey = source === 'byok';

  // ── Step 5.4 — relay to sivants-api ───────────────────────────────────────
  const relay = await relayWhisperTranscription({
    audio, sessionId: sid, useByokKey, byokKey, mimeType,
  });

  // ── Step 5.6 — quota_exceeded from the relay (authoritative) ──────────────
  if (!relay.ok && relay.error === 'quota_exceeded') {
    log(`[apollo-voice] whisper-quota-exceeded session=${sid} minutesUsed=${relay.minutesUsed ?? minutesAllowed}`);
    return failedRecoverable('whisper_quota_exceeded', QUOTA_EXCEEDED_SUMMARY);
  }
  // ── Step 5.8 — invalid audio ──────────────────────────────────────────────
  if (!relay.ok && relay.error === 'invalid_audio') {
    log(`[apollo-voice] whisper-invalid-audio session=${sid} reason=relay`);
    return failedRecoverable('invalid_audio', INVALID_AUDIO_SUMMARY);
  }
  // ── Step 5.7 — upstream unavailable / timeout / duplicate / unknown ───────
  if (!relay.ok) {
    log(`[apollo-voice] whisper-unavailable session=${sid} reason=${relay.error || 'upstream_unavailable'}`);
    return failedRecoverable('whisper_unavailable', UNAVAILABLE_SUMMARY);
  }

  // ── Step 5.5 — success: record usage + return ─────────────────────────────
  const provider = useByokKey ? 'whisper-byok' : 'whisper-subscription';
  _deps.insertSttUsage({
    sessionId: sid,
    userId,
    provider,
    durationSeconds: relay.durationSeconds,
    byokUsed: useByokKey,
    timestamp: new Date().toISOString(),
  });

  if (useByokKey) {
    log(`[apollo-voice] whisper-transcribe-byok session=${sid} duration=${relay.durationSeconds}s chars=${relay.text.length} byok=true`);
  } else {
    const remaining = Math.max(
      0, minutesAllowed - (minutesUsed + relay.durationSeconds / 60),
    );
    log(`[apollo-voice] whisper-transcribe session=${sid} duration=${relay.durationSeconds}s chars=${relay.text.length} byok=false quota_remaining=${Math.round(remaining * 10) / 10}min`);
  }

  return ok(
    {
      sessionId: sid,
      transcribedText: relay.text,
      provider: 'whisper',
      durationMs: sessionDurationMs,
      byokUsed: useByokKey,
    },
    'Transcribed via Whisper',
  );
}

// ---------------------------------------------------------------------------
// Subscription quota reconciliation (Phase 7b.1 stub)
// ---------------------------------------------------------------------------

/**
 * Reconcile the local stt_usage cache against sivants-api's authoritative
 * monthly count. STUB — the sivants-api GET /stt/usage endpoint does not exist
 * yet (separate repo). When it ships this should GET
 * { minutesUsed, minutesAllowed } for the authenticated user; Apollo should
 * call it on panel open (or once per session). Wiring the call site is
 * intentionally deferred to a follow-up — see COMPLETION_LOG.md #2271.
 *
 * @param {string|null} [_userId]
 * @returns {Promise<{ minutesUsed: number, minutesAllowed: number } | null>}
 */
export async function reconcileWhisperUsage(_userId = null) {
  // STUB: returns null until sivants-api GET /stt/usage is live.
  return null;
}

/**
 * Resolve Whisper subscription usage for UI display (Apollo Voice Phase 7e —
 * #2281). sivants-api is the authoritative quota source: this tries
 * reconcileWhisperUsage() first and only falls back to the local stt_usage
 * cache when the sivants-api endpoint is not live yet. The `source` field tells
 * the caller which path was used. Never throws.
 *
 * @param {string|null} [userId]
 * @returns {Promise<{ minutesUsed:number, minutesAllowed:number, source:'sivants-api'|'local' }>}
 */
export async function getWhisperUsageForDisplay(userId = null) {
  try {
    const remote = await reconcileWhisperUsage(userId);
    if (remote && typeof remote.minutesUsed === 'number' && typeof remote.minutesAllowed === 'number') {
      return {
        minutesUsed: remote.minutesUsed,
        minutesAllowed: remote.minutesAllowed,
        source: 'sivants-api',
      };
    }
  } catch { /* fall through to the local cache */ }
  const local = _deps.getMonthlyWhisperMinutes(userId);
  return {
    minutesUsed: local.minutesUsed,
    minutesAllowed: local.minutesAllowed,
    source: 'local',
  };
}
