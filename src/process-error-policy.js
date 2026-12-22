export function isFileWatcherException(err) {
  if (!err) return false;
  if (err.syscall === 'watch') return true;

  const message = String(err.message || err || '');
  const code = String(err.code || '');
  if (!/^(EPERM|ENOENT)$/i.test(code) && !/\b(?:EPERM|ENOENT)\b/i.test(message)) return false;

  return /(?:^|[,:]\s*)watch(?:\b|$)/i.test(message)
    || /\boperation not permitted,\s*watch\b/i.test(message)
    || /\bno such file or directory,\s*watch\b/i.test(message);
}

// Electron can surface a late console write after app.quit() has already
// closed the renderer/IPC channel. Treat only that shutdown-scoped EIO/EPIPE
// as expected; the same error while Orbit is live must remain a real crash.
export function isExpectedShutdownIoException(err, { exitIntent = false, appQuitting = false } = {}) {
  if (!exitIntent && !appQuitting) return false;
  const code = String(err?.code || '');
  const message = String(err?.message || err || '');
  return /^(?:EIO|EPIPE)$/i.test(code)
    || /\bwrite\s+(?:EIO|EPIPE)\b/i.test(message);
}

// A cancellation is not a fault. `AbortController.abort()` dispatches its listeners
// through EventTarget, and per spec an exception thrown inside a listener is
// REPORTED as an uncaught exception rather than propagated to the caller. That is
// why neither the try/catch around the relay message handler nor the tunnel path's
// own `err.name === 'AbortError'` guard can catch it: both are correct and both are
// bypassed by the dispatch mechanism.
//
// On 2026-09-10T17:40:37Z an abort raised while handling a relay tunnel:req_abort
// frame (src/relay-client.js) reached uncaughtException and took the server down,
// failing four in-flight prompts that had nothing to do with the tunnel: cadenze
// #314, orbit #7362, orbit #7346 and sivants-api #247.
//
// An AbortError means an operation was cancelled. It never indicates a corrupt
// process, so it must not be grounds for killing the server and every run on it.
export function isCancellationException(err) {
  if (!err) return false;
  if (String(err.name || '') === 'AbortError') return true;
  return String(err.code || '') === 'ABORT_ERR';
}
