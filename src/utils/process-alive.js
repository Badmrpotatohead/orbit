/**
 * Check whether an operating-system process is alive.
 *
 * PID -1 is never a real process (kill(-1, 0) would address every process the
 * caller may signal), so it is reported as not alive without probing.
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (Number(pid) === -1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH is the one authoritative "gone" result. Permission and other
    // probe errors are indeterminate and therefore count as alive.
    return error?.code !== 'ESRCH';
  }
}
