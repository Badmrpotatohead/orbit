// #8557 — a run parked on a tool-permission ask (PreToolUse hook "ask" or a settings rule)
// waits for a person. The park itself is the existing awaiting_input row; this file owns the
// one extra thing: a single notice after the ask has gone unanswered for two hours.
// It never answers and never denies. Waiting time is not work time: isLiveAwaitingInput
// (needs-input.js) already exempts a parked live PTY from the idle monitor.

export const PERMISSION_WAITING_PREFIX = 'Waiting for you:';
// Operator-set in the prompt (#8557): one notification at 2 hours, no answer, no timer-deny.
export const PERMISSION_LONG_WAIT_MS = 2 * 60 * 60 * 1000;

export function isPermissionWaitQuestion(question) {
  return String(question || '').trim().startsWith(PERMISSION_WAITING_PREFIX);
}

/** "<project> #N has been waiting 2h on: <command>" */
export function permissionLongWaitMessage({ project, promptNumber, question }) {
  const command = String(question || '').trim().slice(PERMISSION_WAITING_PREFIX.length).trim();
  const id = promptNumber ? ` #${String(promptNumber).replace(/^#/, '')}` : '';
  return `${project || 'A run'}${id} has been waiting 2h on: ${command || 'a tool permission'}`;
}

/**
 * Arm the single long-wait notice. `stillWaiting()` is re-checked when the timer fires so an
 * ask answered, replaced or ended in the meantime sends nothing. Returns a cancel function.
 */
export function scheduleLongWaitNotice({
  question, stillWaiting, notify, delayMs = PERMISSION_LONG_WAIT_MS,
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  if (!isPermissionWaitQuestion(question)) return () => {};
  let fired = false;
  const handle = setTimer(() => {
    if (fired) return;
    fired = true;
    let waiting = false;
    try { waiting = stillWaiting() === true; } catch { waiting = false; }
    if (waiting) notify();
  }, delayMs);
  if (typeof handle?.unref === 'function') handle.unref();
  return () => { fired = true; clearTimer(handle); };
}
