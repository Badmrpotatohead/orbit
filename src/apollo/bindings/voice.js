// ============================================================
// Orbit — Apollo Voice Bindings (Phase 7a — #2268 / Phase 7b.1 — #2271)
// ============================================================
// STT session lifecycle for Apollo Voice. These bindings own the server-side
// session handle, single-flight enforcement, and [apollo-voice] audit logging.
//
// stopVoiceListening has two transcription modes, selected by the caller via
// the explicit `sttProvider` option (the server does not read stored prefs —
// this keeps session-local overrides working without server-side session
// state):
//   - 'web-speech' (default) — transcription is done client-side via the Web
//     Speech API, so the binding returns transcribedText: null.
//   - 'whisper' (Phase 7b.1) — captured audio is relayed to OpenAI Whisper via
//     sivants-api; the binding returns transcribedText as a string.
// Contract: transcribedText === null  → Web Speech mode (client-side)
//           transcribedText is string → Whisper mode (server-side).
//
// Envelope pattern matches src/apollo/bindings/*.js (ok / failedRecoverable).
// Audit logging is intentionally NOT the withAudit [apollo-action] JSON format:
// voice sessions emit their own [apollo-voice] lines per the Apollo Voice spec
// (apollo-orchestration-spec-v2.md → Apollo Voice → Audit log).

import { randomBytes } from 'node:crypto';
import { ok, failedRecoverable } from '../envelope.js';
import { log } from '../../logger.js';
import { transcribeWhisperSession } from '../../whisper-stt.js';
import { synthesizeSpeech } from '../../apollo-tts.js';

// Per-binding metadata. Voice is its own tier; it is declared locally rather
// than in src/apollo/registry.js because that registry's validateBindingMetadata
// only recognises the Read/Queue/Operate/Build/Generate tiers. Keeping the
// metadata here avoids a module-load validation throw while still publishing
// the binding flags the spec calls for.
export const VOICE_BINDINGS = Object.freeze({
  'orbit.startVoiceListening': Object.freeze({
    tier: 'Voice',
    destructive: false,
    affectsProduction: false,
    batchable: false,
    singleFlight: true,
  }),
  'orbit.stopVoiceListening': Object.freeze({
    tier: 'Voice',
    destructive: false,
    affectsProduction: false,
    batchable: false,
    singleFlight: false,
  }),
  'orbit.speakResponse': Object.freeze({
    tier: 'Voice',
    destructive: false,
    affectsProduction: false,
    batchable: false,
  }),
});

// Single-flight session state. Orbit runs a single server process shared by
// every renderer window (the Electron app spawns the server as one child
// process and both the dashboard panel and the detached Apollo window talk to
// it), so a module-level variable correctly enforces one voice session per
// Orbit instance.
let _activeVoiceSession = null; // { sessionId: string, startedAt: number } | null

/** Test-only — reset single-flight state between tests. */
export function _resetVoiceState() { _activeVoiceSession = null; }
/** Test-only — inspect single-flight state. */
export function _getActiveVoiceSession() { return _activeVoiceSession; }

function newSessionId() {
  return 'vs_' + randomBytes(6).toString('hex');
}

// ── orbit.startVoiceListening ────────────────────────────────────────────────

/**
 * Begin a voice (STT) session. Single-flight: a second call while a session is
 * already active returns failed_recoverable immediately.
 * @returns {import('../envelope.js').ServiceResult<{sessionId:string,provider:string}>}
 */
export function startVoiceListening() {
  if (_activeVoiceSession) {
    return failedRecoverable(
      'Voice session already active',
      'Voice input already active in another Apollo window. Stop that session first.',
    );
  }
  const sessionId = newSessionId();
  _activeVoiceSession = { sessionId, startedAt: Date.now() };
  log(`[apollo-voice] startVoiceListening session=${sessionId} provider=web-speech`);
  return ok(
    { sessionId, provider: 'web-speech' },
    'Voice listening started',
  );
}

// ── orbit.stopVoiceListening ─────────────────────────────────────────────────

/**
 * End a voice session. Clears the single-flight slot when the sessionId matches
 * the active session (or when no sessionId is supplied).
 *
 * Web Speech mode (default): transcription is client-side, so transcribedText
 * is always null — behaviour is unchanged from the Phase 7a stub.
 *
 * Whisper mode (opts.sttProvider === 'whisper'): the captured audio Buffer is
 * relayed to OpenAI Whisper via sivants-api; the returned envelope carries the
 * transcribed string, or a failed_recoverable envelope if quota is exhausted,
 * the relay is unavailable, or the audio is invalid.
 *
 * @param {string|null} [sessionId]
 * @param {{ sttProvider?: 'web-speech'|'whisper', audio?: Buffer|null,
 *           userId?: string|null }} [opts]
 * @returns {Promise<import('../envelope.js').ServiceResult>}
 */
export async function stopVoiceListening(sessionId, opts = {}) {
  const { sttProvider = 'web-speech', audio = null, userId = null } = opts || {};
  const session = _activeVoiceSession;
  let durationMs = 0;

  // Clear single-flight only when the id matches (or none was given). A stop
  // for a non-matching id must not tear down a different active session.
  if (session && (sessionId == null || session.sessionId === sessionId)) {
    durationMs = Date.now() - session.startedAt;
    _activeVoiceSession = null;
  }

  const loggedId = sessionId || session?.sessionId || 'unknown';

  // ── Whisper path (Phase 7b.1) — server-side transcription. transcribeWhisper-
  // Session emits its own [apollo-voice] audit line and returns the envelope. ─
  if (sttProvider === 'whisper') {
    return transcribeWhisperSession({
      sessionId: loggedId,
      audio,
      userId,
      sessionDurationMs: durationMs,
    });
  }

  // ── Web Speech path (Phase 7a — unchanged) — transcription is client-side,
  // so transcribedText is always null. ──────────────────────────────────────
  log(`[apollo-voice] stopVoiceListening session=${loggedId} duration=${durationMs}ms provider=web-speech`);

  return ok(
    { sessionId: loggedId, transcribedText: null, provider: 'web-speech', durationMs },
    'Voice session stopped',
  );
}

// ── orbit.speakResponse (Phase 7c — #2275) ───────────────────────────────────

/**
 * Synthesize Apollo's spoken response via ElevenLabs (Sivants subscription
 * relay, or a BYOK ElevenLabs key). Returns a ServiceResult whose data carries
 * an audioStreamUrl — the renderer fetches and plays that. Audio is never
 * materialized in the envelope.
 *
 * The binding is intentionally lean: it delegates to synthesizeSpeech() in
 * src/apollo-tts.js (same split as stopVoiceListening → transcribeWhisper-
 * Session) so the relay + stream-registry logic stays unit-testable.
 *
 * Verbosity is the caller's decision — this synthesizes exactly the `text` it
 * receives. A failed_recoverable envelope (elevenlabs_quota /
 * elevenlabs_unavailable / no_text) is the client's signal to fall back to
 * OS-native TTS.
 *
 * @param {{ text: string, sessionId: string, userId?: string|null }} args
 * @returns {Promise<import('../envelope.js').ServiceResult>}
 */
export async function speakResponse({ text, sessionId, userId = null } = {}) {
  return synthesizeSpeech({ text, sessionId, userId });
}
