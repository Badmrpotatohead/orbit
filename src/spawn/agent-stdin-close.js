// ─── Headless agent stdin close ───────────────────────────────────────────────
// Close a headless agent child's stdin exactly once, whether or not the child's
// 'spawn' event has already been emitted.
//
// Root cause this guards (endurance run 11, authority-git queue row 683):
// the headless Codex and Antigravity branches closed stdin from a
// `child.on('spawn', …)` listener, but the spawn call site is separated from
// that listener binding by several `await`s. Node emits 'spawn' on a nextTick
// after a successful spawn, so by the time the listener is attached the event
// has already fired and is gone forever. stdin therefore stayed open, `codex`
// blocked on "Reading additional input from stdin...", emitted zero bytes for
// 31 minutes, and the liveness watchdog correctly terminated a genuinely hung
// agent. The watchdog was right; the spawn path was wrong.
//
// `child.pid` is assigned synchronously by child_process.spawn() on success, so
// a positive pid is proof the process exists and stdin can be closed right now.
// The 'spawn' listener is still bound as a belt-and-braces path for callers that
// hand us a child before it has spawned; `close()` is idempotent either way.

export function closeAgentStdinWhenSpawned(child, { onClosed = null } = {}) {
  if (!child || typeof child !== 'object') return { timing: 'unavailable', closed: false };

  let closed = false;
  const close = (timing) => {
    if (closed) return false;
    closed = true;
    try { child.stdin?.end?.(); } catch { /* already closed or never piped */ }
    try { onClosed?.(timing); } catch { /* diagnostic only */ }
    return true;
  };

  if (typeof child.once === 'function') {
    try { child.once('spawn', () => close('spawn-event')); } catch { /* ignore */ }
  } else if (typeof child.on === 'function') {
    try { child.on('spawn', () => close('spawn-event')); } catch { /* ignore */ }
  }

  const pid = Number(child.pid);
  if (Number.isInteger(pid) && pid > 0) {
    close('immediate');
    return { timing: 'immediate', closed: true };
  }
  return { timing: 'deferred', closed: false };
}

export default closeAgentStdinWhenSpawned;

// Child stdin errors are asynchronous stream events, not throws from write/end.
// A completed agent closing its reader must not crash Orbit and interrupt other
// rows' publishing. Fence this input channel; real process exit still settles it.
export function observeAgentStdinFault(child, { onFault = () => {} } = {}) {
  if (typeof child?.stdin?.on !== 'function') return false;
  let faulted = false;
  child.stdin.on('error', error => {
    if (faulted) return;
    faulted = true;
    child._orbitStdinFault = { code: error?.code || null, message: error?.message || String(error) };
    try { onFault(child._orbitStdinFault); } catch { /* diagnostics cannot revive a closed pipe */ }
  });
  return true;
}
