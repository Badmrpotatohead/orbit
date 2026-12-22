import stripAnsi from 'strip-ansi';

export const MOBILE_OUTPUT_MAX_BYTES = 8 * 1024;
export const MOBILE_OUTPUT_INTERVAL_MS = 250;
// The PWA renews its watch every 20s while a CLI window is open and visible;
// 45s tolerates one missed renewal before streaming for that session stops.
export const MOBILE_OUTPUT_WATCH_TTL_MS = 45_000;

function capUtf8Tail(value, maxBytes) {
  let text = String(value || '');
  while (Buffer.byteLength(text, 'utf8') > maxBytes) text = text.slice(1);
  return text;
}

function isMobileOutputRunner(value) {
  const runner = String(value || '').trim().toLowerCase();
  return runner === 'codex' || runner === 'claude' || runner === 'claude-code';
}

/**
 * Coalesces raw PTY chunks for the mobile /events stream without changing the
 * desktop CLI stream. Each session gets at most one output event per interval,
 * and each event contains only the ANSI-free UTF-8 tail the PWA can display.
 *
 * Output is only broadcast for sessions a phone is actively watching: the PWA
 * holds a renewable lease while a CLI window is open, and catches up from the
 * log tail when it opens one. Unwatched sessions cost nothing per chunk.
 */
export function createMobileOutputBroadcaster({
  broadcastDeployEvent = () => {},
  intervalMs = MOBILE_OUTPUT_INTERVAL_MS,
  maxBytes = MOBILE_OUTPUT_MAX_BYTES,
  watchTtlMs = MOBILE_OUTPUT_WATCH_TTL_MS,
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const pendingBySession = new Map();
  const watchExpiryBySession = new Map();

  function isWatched(sessionId) {
    const id = String(sessionId || '');
    const expiresAt = watchExpiryBySession.get(id);
    if (expiresAt == null) return false;
    if (expiresAt > now()) return true;
    watchExpiryBySession.delete(id);
    return false;
  }

  function watch(sessionId) {
    const id = String(sessionId || '');
    if (!id) return null;
    const expiresAt = now() + Math.max(1, Number(watchTtlMs) || MOBILE_OUTPUT_WATCH_TTL_MS);
    watchExpiryBySession.set(id, expiresAt);
    return expiresAt;
  }

  function unwatch(sessionId) {
    const id = String(sessionId || '');
    const pending = pendingBySession.get(id);
    if (pending?.timer != null) clearTimeoutFn(pending.timer);
    pendingBySession.delete(id);
    return watchExpiryBySession.delete(id);
  }

  function flush(sessionId) {
    const id = String(sessionId || '');
    const pending = pendingBySession.get(id);
    if (!pending) return false;
    if (pending.timer != null) clearTimeoutFn(pending.timer);
    pendingBySession.delete(id);
    if (!pending.data) return false;
    try {
      broadcastDeployEvent({
        type: 'output',
        project: pending.project,
        sessionId: id,
        queueRowId: pending.queueRowId,
        promptNumber: pending.promptNumber,
        data: pending.data,
      });
    } catch {
      return false;
    }
    return true;
  }

  function publish({ project, sessionId, runner, data, queueRowId = null, promptNumber = null }) {
    const id = String(sessionId || '');
    if (!id || !isMobileOutputRunner(runner) || data == null) return false;
    if (!isWatched(id)) return false;
    const clean = stripAnsi(String(data));
    if (!clean) return false;

    let pending = pendingBySession.get(id);
    if (!pending) {
      pending = {
        project,
        queueRowId,
        promptNumber,
        data: '',
        timer: null,
      };
      pendingBySession.set(id, pending);
    } else {
      pending.project = project ?? pending.project;
      pending.queueRowId = queueRowId ?? pending.queueRowId;
      pending.promptNumber = promptNumber ?? pending.promptNumber;
    }
    pending.data = capUtf8Tail(`${pending.data}${clean}`, maxBytes);
    if (pending.timer == null) {
      pending.timer = setTimeoutFn(() => flush(id), Math.max(1, Number(intervalMs) || MOBILE_OUTPUT_INTERVAL_MS));
      pending.timer?.unref?.();
    }
    return true;
  }

  return Object.freeze({ publish, flush, watch, unwatch, isWatched });
}
